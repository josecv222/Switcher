mod decode;

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::http::{header, Response, StatusCode};
use tauri_plugin_dialog::DialogExt;

/// Extensiones que la app reconoce como imagen.
/// HEIC/HEIF (formato de iPhone) y TIFF se decodifican en Rust; el resto lo pinta el WebView directo.
const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "jfif", "png", "webp", "gif", "bmp", "avif", "heic", "heif", "hif", "tif", "tiff",
];

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ImageEntry {
    path: String,
    name: String,
    ext: String,
    size: u64,
    modified: u64,
    /// Subcarpeta relativa a la carpeta elegida ("" si está en la raíz).
    folder: String,
}

fn is_image(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    IMAGE_EXTS.contains(&ext.as_str()).then_some(ext)
}

fn collect(root: &Path, dir: &Path, recursive: bool, out: &mut Vec<ImageEntry>) {
    let Ok(read) = std::fs::read_dir(dir) else { return };
    for entry in read.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            if recursive {
                let hidden = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with('.') || n.starts_with('$'));
                if !hidden {
                    collect(root, &path, recursive, out);
                }
            }
            continue;
        }
        let Some(ext) = is_image(&path) else { continue };
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let folder = path
            .parent()
            .and_then(|p| p.strip_prefix(root).ok())
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        out.push(ImageEntry {
            path: path.to_string_lossy().into_owned(),
            name: entry.file_name().to_string_lossy().into_owned(),
            ext,
            size: meta.len(),
            modified,
            folder,
        });
    }
}

#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .set_title("Elige una carpeta con fotos")
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
}

#[derive(Serialize)]
struct ScanResult {
    root: String,
    items: Vec<ImageEntry>,
}

#[tauri::command]
async fn scan_folder(path: String, recursive: bool) -> Result<ScanResult, String> {
    let mut root = PathBuf::from(&path);
    // Si arrastran un archivo, usamos la carpeta que lo contiene.
    if root.is_file() {
        root = root.parent().map(Path::to_path_buf).unwrap_or(root);
    }
    if !root.is_dir() {
        return Err("La ruta no es una carpeta válida".into());
    }
    let mut items = Vec::new();
    collect(&root, &root, recursive, &mut items);
    items.sort_by(|a, b| natural_cmp(&a.path.to_lowercase(), &b.path.to_lowercase()));
    Ok(ScanResult { root: root.to_string_lossy().into_owned(), items })
}

/// Envía el archivo a la Papelera de reciclaje (recuperable), nunca lo borra para siempre.
#[tauri::command]
async fn trash_file(path: String) -> Result<(), String> {
    decode::forget(&path);
    trash::delete(&path).map_err(|e| format!("No se pudo mover a la papelera: {e}"))
}

/// Deshacer: saca de la Papelera el elemento borrado más reciente con esa ruta original.
#[tauri::command]
async fn restore_file(path: String) -> Result<(), String> {
    #[cfg(any(windows, all(unix, not(target_os = "macos"))))]
    {
        let target = PathBuf::from(&path);
        let items = trash::os_limited::list().map_err(|e| e.to_string())?;
        let item = items
            .into_iter()
            .filter(|i| i.original_parent.join(&i.name) == target)
            .max_by_key(|i| i.time_deleted)
            .ok_or("No encontré el archivo en la Papelera")?;
        trash::os_limited::restore_all([item]).map_err(|e| e.to_string())
    }
    #[cfg(target_os = "macos")]
    {
        let _ = path;
        Err("Deshacer no está disponible en macOS".into())
    }
}

/// Pregunta la carpeta de destino para las fotos que se mandan con ↑.
#[tauri::command]
async fn pick_destination(app: tauri::AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .set_title("¿A qué carpeta muevo las fotos? (↑)")
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
}

/// Nombre libre en `dir`: "foto.jpg", "foto (1).jpg", "foto (2).jpg"...
fn free_name(dir: &Path, file_name: &std::ffi::OsStr) -> PathBuf {
    let first = dir.join(file_name);
    if !first.exists() {
        return first;
    }
    let p = Path::new(file_name);
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (1..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|c| !c.exists())
        .unwrap()
}

/// Mueve un archivo; si origen y destino están en discos distintos, copia y luego borra.
fn move_path(from: &Path, to: &Path) -> Result<(), String> {
    match std::fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(_) => {
            std::fs::copy(from, to).map_err(|e| format!("No se pudo copiar: {e}"))?;
            if let Err(e) = std::fs::remove_file(from) {
                let _ = std::fs::remove_file(to); // no dejar duplicados
                return Err(format!("No se pudo quitar el original: {e}"));
            }
            Ok(())
        }
    }
}

/// Mueve la foto a la carpeta destino y devuelve su nueva ruta.
#[tauri::command]
async fn move_file(path: String, dest_dir: String) -> Result<String, String> {
    let from = PathBuf::from(&path);
    let dir = PathBuf::from(&dest_dir);
    if !dir.is_dir() {
        return Err("La carpeta de destino ya no existe".into());
    }
    if from.parent() == Some(dir.as_path()) {
        return Err("La foto ya está en la carpeta de destino".into());
    }
    let name = from.file_name().ok_or("Ruta inválida")?;
    let to = free_name(&dir, name);
    decode::forget(&path);
    move_path(&from, &to)?;
    Ok(to.to_string_lossy().into_owned())
}

/// Deshacer un movimiento: devuelve la foto a su ruta original.
#[tauri::command]
async fn unmove_file(from: String, to: String) -> Result<(), String> {
    let (from, to) = (PathBuf::from(from), PathBuf::from(to));
    if to.exists() {
        return Err("Ya existe otro archivo con ese nombre en la carpeta original".into());
    }
    move_path(&from, &to)
}

/// Carpeta pasada por línea de comandos (p. ej. "Abrir con Switcher").
#[tauri::command]
fn initial_folder() -> Option<String> {
    std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .find(|p| p.exists())
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
fn reveal_file(path: String) {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer")
            .arg(format!("/select,{path}"))
            .spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = path;
    }
}

/// Orden "natural": IMG_2 antes que IMG_10.
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut ai, mut bi) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (ai.peek(), bi.peek()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, _) => return std::cmp::Ordering::Less,
            (_, None) => return std::cmp::Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let mut na = String::new();
                while let Some(c) = ai.peek().filter(|c| c.is_ascii_digit()) {
                    na.push(*c);
                    ai.next();
                }
                let mut nb = String::new();
                while let Some(c) = bi.peek().filter(|c| c.is_ascii_digit()) {
                    nb.push(*c);
                    bi.next();
                }
                let (ta, tb) = (na.trim_start_matches('0'), nb.trim_start_matches('0'));
                let ord = ta.len().cmp(&tb.len()).then(ta.cmp(tb));
                if ord != std::cmp::Ordering::Equal {
                    return ord;
                }
            }
            (Some(x), Some(y)) => {
                let ord = x.cmp(y);
                if ord != std::cmp::Ordering::Equal {
                    return ord;
                }
                ai.next();
                bi.next();
            }
        }
    }
}

fn mime_for(ext: &str) -> &'static str {
    match ext {
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        _ => "application/octet-stream",
    }
}

/// Sirve las imágenes al WebView por el protocolo `img://`.
fn serve_image(uri: &tauri::http::Uri) -> Response<Vec<u8>> {
    let raw = uri.path().trim_start_matches('/');
    let path = percent_encoding::percent_decode_str(raw)
        .decode_utf8_lossy()
        .into_owned();
    let p = PathBuf::from(&path);
    let ext = is_image(&p).unwrap_or_default();

    let raw = |e: &str| std::fs::read(&p).map(|b| (b, mime_for(e))).map_err(|e| e.to_string());
    let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);

    // Todo lo que sea foto se reduce en Rust (WIC, con hilos y SIMD) a <= 2048 px:
    // así el WebView nunca sube texturas de 12-48 MP a la GPU y las animaciones no se traban.
    let result: Result<(Vec<u8>, &str), String> = match ext.as_str() {
        "" => Err("Formato no soportado".into()),
        // animados / sin decodificador nativo: tal cual
        "gif" | "avif" => raw(&ext),
        // PNG pequeños (capturas) mantienen transparencia y nitidez
        "png" if size < 6 * 1024 * 1024 => raw(&ext),
        "heic" | "heif" | "hif" | "tif" | "tiff" => {
            decode::to_jpeg(&path, true).map(|b| ((*b).clone(), "image/jpeg"))
        }
        e => decode::to_jpeg(&path, false)
            .map(|b| ((*b).clone(), "image/jpeg"))
            .or_else(|_| raw(e)),
    };

    match result {
        Ok((body, mime)) => Response::builder()
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::CACHE_CONTROL, "private, max-age=3600")
            .body(body)
            .unwrap(),
        Err(err) => Response::builder()
            .status(StatusCode::UNPROCESSABLE_ENTITY)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(err.into_bytes())
            .unwrap(),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .register_asynchronous_uri_scheme_protocol("img", |_ctx, request, responder| {
            std::thread::spawn(move || responder.respond(serve_image(request.uri())));
        })
        .invoke_handler(tauri::generate_handler![
            pick_folder,
            scan_folder,
            trash_file,
            restore_file,
            reveal_file,
            pick_destination,
            move_file,
            unmove_file,
            initial_folder
        ])
        .run(tauri::generate_context!())
        .expect("error al iniciar Switcher");
}
