//! Decodificación de formatos que el WebView no entiende (HEIC/HEIF de iPhone, TIFF).
//!
//! En Windows se usa WIC (Windows Imaging Component), que lee HEIC con las extensiones
//! "HEIF Image Extensions" + "HEVC Video Extensions" de la Microsoft Store.
//! Si WIC falla y hay `ffmpeg` en el PATH, se usa como respaldo.
//! El resultado se convierte a JPEG y se guarda en una caché pequeña en memoria.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock};

/// Lado mayor máximo del JPEG que se manda a la interfaz: nítido en la tarjeta incluso con escala 200 %,
/// pero mucho más liviano para la GPU que una foto de 12-48 MP.
const MAX_SIDE: u32 = 2048;
const CACHE_ITEMS: usize = 16;

type Cache = Mutex<VecDeque<(String, Arc<Vec<u8>>)>>;

fn cache() -> &'static Cache {
    static C: OnceLock<Cache> = OnceLock::new();
    C.get_or_init(|| Mutex::new(VecDeque::new()))
}

pub fn forget(path: &str) {
    if let Ok(mut c) = cache().lock() {
        c.retain(|(p, _)| p != path);
    }
}

pub fn to_jpeg(path: &str, allow_ffmpeg: bool) -> Result<Arc<Vec<u8>>, String> {
    if let Some(hit) = cache()
        .lock()
        .ok()
        .and_then(|c| c.iter().find(|(p, _)| p == path).map(|(_, b)| b.clone()))
    {
        return Ok(hit);
    }

    let bytes = Arc::new(decode_any(path, allow_ffmpeg)?);
    if let Ok(mut c) = cache().lock() {
        c.push_back((path.to_string(), bytes.clone()));
        while c.len() > CACHE_ITEMS {
            c.pop_front();
        }
    }
    Ok(bytes)
}

fn decode_any(path: &str, allow_ffmpeg: bool) -> Result<Vec<u8>, String> {
    #[cfg(windows)]
    let wic_err = match wic::decode(path, MAX_SIDE) {
        Ok((w, h, rgb)) => return encode_jpeg(w, h, &rgb),
        Err(e) => e,
    };
    #[cfg(not(windows))]
    let wic_err = String::from("WIC no disponible");

    if !allow_ffmpeg {
        return Err(wic_err);
    }
    ffmpeg_fallback(path).map_err(|ff| {
        format!(
            "No se pudo decodificar la imagen.\nWIC: {wic_err}\nffmpeg: {ff}\n\
             Instala \"HEIF Image Extensions\" y \"HEVC Video Extensions\" desde Microsoft Store."
        )
    })
}

fn encode_jpeg(w: u32, h: u32, rgb: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(rgb.len() / 6);
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90)
        .encode(rgb, w, h, image::ExtendedColorType::Rgb8)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn ffmpeg_fallback(path: &str) -> Result<Vec<u8>, String> {
    let mut cmd = std::process::Command::new("ffmpeg");
    cmd.args(["-v", "error", "-i", path, "-frames:v", "1", "-vf"])
        .arg(format!(
            "scale='min({MAX_SIDE},iw)':'min({MAX_SIDE},ih)':force_original_aspect_ratio=decrease"
        ))
        .args(["-q:v", "3", "-f", "image2pipe", "-vcodec", "mjpeg", "-"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() && !out.stdout.is_empty() {
        Ok(out.stdout)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[cfg(windows)]
mod wic {
    use windows::core::{Interface, HSTRING};
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::System::Variant::{VT_UI2, VT_UI4};
    use windows::Win32::Foundation::GENERIC_READ;
    use windows::Win32::Graphics::Imaging::*;
    use windows::Win32::System::Com::*;

    /// Devuelve (ancho, alto, píxeles RGB 8 bits) ya escalado y con la orientación aplicada.
    pub fn decode(path: &str, max_side: u32) -> Result<(u32, u32, Vec<u8>), String> {
        unsafe { decode_inner(path, max_side) }.map_err(|e| e.message().to_string())
    }

    unsafe fn decode_inner(path: &str, max_side: u32) -> windows::core::Result<(u32, u32, Vec<u8>)> {
        // Cada hilo del protocolo inicializa COM; si ya estaba, no pasa nada.
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

        let factory: IWICImagingFactory =
            CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
        let decoder = factory.CreateDecoderFromFilename(
            &HSTRING::from(path),
            None,
            GENERIC_READ,
            WICDecodeMetadataCacheOnDemand,
        )?;
        let frame = decoder.GetFrame(0)?;

        let (mut w, mut h) = (0u32, 0u32);
        frame.GetSize(&mut w, &mut h)?;
        let orientation = read_orientation(&frame);

        let mut source: IWICBitmapSource = frame.cast()?;

        // 1) Escalar (antes de rotar: es más barato).
        let longest = w.max(h);
        if longest > max_side {
            let k = max_side as f64 / longest as f64;
            let (nw, nh) = (((w as f64) * k).round().max(1.0) as u32, ((h as f64) * k).round().max(1.0) as u32);
            let scaler = factory.CreateBitmapScaler()?;
            scaler.Initialize(&source, nw, nh, WICBitmapInterpolationModeHighQualityCubic)?;
            source = scaler.cast()?;
            (w, h) = (nw, nh);
        }

        // 2) Orientación (fotos de iPhone en vertical vienen rotadas por metadatos).
        let transform = match orientation {
            2 => WICBitmapTransformFlipHorizontal,
            3 => WICBitmapTransformRotate180,
            4 => WICBitmapTransformFlipVertical,
            5 => WICBitmapTransformOptions(WICBitmapTransformRotate90.0 | WICBitmapTransformFlipHorizontal.0),
            6 => WICBitmapTransformRotate90,
            7 => WICBitmapTransformOptions(WICBitmapTransformRotate270.0 | WICBitmapTransformFlipHorizontal.0),
            8 => WICBitmapTransformRotate270,
            _ => WICBitmapTransformRotate0,
        };
        if transform != WICBitmapTransformRotate0 {
            let rot = factory.CreateBitmapFlipRotator()?;
            rot.Initialize(&source, transform)?;
            rot.GetSize(&mut w, &mut h)?;
            source = rot.cast()?;
        }

        // 3) Convertir a RGB 24 bits y copiar píxeles.
        let conv = factory.CreateFormatConverter()?;
        conv.Initialize(
            &source,
            &GUID_WICPixelFormat24bppRGB,
            WICBitmapDitherTypeNone,
            None,
            0.0,
            WICBitmapPaletteTypeCustom,
        )?;
        let stride = w * 3;
        let mut buf = vec![0u8; (stride * h) as usize];
        conv.CopyPixels(std::ptr::null(), stride, &mut buf)?;
        Ok((w, h, buf))
    }

    unsafe fn read_orientation(frame: &IWICBitmapFrameDecode) -> u16 {
        let Ok(reader) = frame.GetMetadataQueryReader() else { return 1 };
        // HEIF expone la orientación en /heifProps; JPEG/TIFF en el EXIF clásico.
        for query in ["/heifProps/Orientation", "System.Photo.Orientation", "/ifd/{ushort=274}"] {
            let mut value = PROPVARIANT::default();
            if reader.GetMetadataByName(&HSTRING::from(query), &mut value).is_ok() {
                let inner = &value.Anonymous.Anonymous;
                let v = match inner.vt {
                    VT_UI2 => inner.Anonymous.uiVal,
                    VT_UI4 => inner.Anonymous.ulVal as u16,
                    _ => 0,
                };
                if (1..=8).contains(&v) {
                    return v;
                }
            }
        }
        1
    }
}
