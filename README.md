# Switcher

Limpia carpetas de fotos deslizando, estilo Tinder: **←** manda la foto a la Papelera de reciclaje, **→** la conserva.

## Stack
- **Backend:** Rust + Tauri 2 (`src-tauri/`)
- **Interfaz:** HTML/CSS/JS sin framework (`ui/`), animaciones por GPU
- **HEIC/HEIF (iPhone) y TIFF:** se decodifican en Rust con WIC de Windows
  (requiere "HEIF Image Extensions" + "HEVC Video Extensions" de Microsoft Store; si falla, usa `ffmpeg` del PATH como respaldo).
  Respeta la orientación de las fotos verticales.
- JPG, PNG, WEBP, GIF, BMP, AVIF los pinta el WebView directamente.

## Uso
| Acción | Teclado | Ratón |
|---|---|---|
| Eliminar (a la Papelera) | `←` | arrastrar a la izquierda / botón ✕ |
| Conservar | `→` | arrastrar a la derecha / botón ♥ |
| Deshacer (restaura desde la Papelera) | `Ctrl+Z` o `Backspace` | botón ↺ |

Mantener la flecha apretada **no** borra en ráfaga (se ignora la repetición de tecla).
También puedes arrastrar una carpeta a la ventana o abrirla con `switcher.exe "C:\ruta\carpeta"`.

## Modo prueba (para ir cambiando el código)
Doble clic en **`Switcher-Prueba.bat`** o ejecuta `npm run dev`.
- Cambios en `ui/` (HTML/CSS/JS) → la ventana se recarga sola.
- Cambios en `src-tauri/` (Rust) → recompila y reabre la app sola.
- Usa su propia identidad (`com.switcher.dev`, "Switcher Prueba"), así que puede convivir con la versión instalada.

## Instalador
```powershell
npm run build    # genera src-tauri/target/release/bundle/nsis/Switcher_x.y.z_x64-setup.exe
```
