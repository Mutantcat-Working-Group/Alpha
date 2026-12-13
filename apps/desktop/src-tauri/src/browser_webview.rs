//! Native placement and construction of browser and component-picker child webviews.

#[cfg(target_os = "macos")]
use tauri::webview::PlatformWebview;
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::{AppHandle, PhysicalPosition, PhysicalSize, Webview, WebviewBuilder, Window};

/// Convert a CSS carrier rectangle to window-relative physical pixels.
/// On macOS, WebKit insets the main document by the native view's safe area; child
/// webviews use the enclosing content view's coordinates without that inset.
/// @param origin - main document origin already read on the main thread.
/// @param scale_factor - window scale factor already read on the main thread.
/// @param x - carrier rectangle left edge in CSS pixels.
/// @param y - carrier rectangle top edge in CSS pixels.
/// @param width - carrier rectangle width in CSS pixels.
/// @param height - carrier rectangle height in CSS pixels.
/// @returns the physical position and size, or the refusal reason.
pub(crate) fn placement(
    origin: (f64, f64),
    scale_factor: f64,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(PhysicalPosition<i32>, PhysicalSize<u32>), String> {
    if !x.is_finite()
        || !y.is_finite()
        || !width.is_finite()
        || !height.is_finite()
        || width <= 0.0
        || height <= 0.0
    {
        return Err("native child webview: rectangle is invalid".to_string());
    }
    let scale_factor = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let to_physical = |value: f64| (value * scale_factor).round();
    let position = PhysicalPosition::new(
        to_physical(origin.0 + x) as i32,
        to_physical(origin.1 + y) as i32,
    );
    let size = PhysicalSize::new(
        to_physical(width).max(1.0) as u32,
        to_physical(height).max(1.0) as u32,
    );
    Ok((position, size))
}

/// Read the main document's logical origin in the window's content view.
/// AppKit geometry is read in a scheduled main-thread callback. The caller may
/// wait for its result because the callback no longer waits for the caller.
#[cfg(target_os = "macos")]
pub(crate) fn viewport_origin(app: &AppHandle) -> (f64, f64) {
    let Some(main) = app.get_webview("main") else {
        return (0.0, 0.0);
    };
    let (send, receive) = std::sync::mpsc::channel();
    let read = move || {
        let callback_send = send.clone();
        let callback = move |native: PlatformWebview| {
            // Tauri keeps the WKWebView alive for this main-thread callback.
            let view = unsafe { &*(native.inner() as *const objc2_app_kit::NSView) };
            let origin = unsafe { view.superview() }
                .map(|parent| {
                    let frame = view.frame();
                    let inset = view.safeAreaInsets();
                    let top = if parent.isFlipped() {
                        frame.origin.y
                    } else {
                        parent.bounds().size.height - frame.origin.y - frame.size.height
                    };
                    (frame.origin.x + inset.left, top + inset.top)
                })
                .unwrap_or((0.0, 0.0));
            let _ = callback_send.send(origin);
        };
        if main.with_webview(callback).is_err() {
            let _ = send.send((0.0, 0.0));
        }
    };
    if objc2::MainThreadMarker::new().is_some() {
        read();
        return receive.recv().unwrap_or((0.0, 0.0));
    }
    if app.run_on_main_thread(read).is_err() {
        return (0.0, 0.0);
    }
    receive
        .recv_timeout(std::time::Duration::from_secs(1))
        .unwrap_or((0.0, 0.0))
}

/// Other platforms expose the main document at the content view's origin.
#[cfg(not(target_os = "macos"))]
pub(crate) fn viewport_origin(_app: &AppHandle) -> (f64, f64) {
    (0.0, 0.0)
}

/// Attach a browser document to the shell window.
/// The caller runs outside the main thread, as required by Tauri's child creation API.
/// @param window - shell window hosting the document.
/// @param builder - document URL and navigation handlers.
/// @param position - document origin in physical pixels.
/// @param size - document dimensions in physical pixels.
/// @returns the attached child webview, or its creation error.
pub(crate) fn add_child(
    window: &Window,
    builder: WebviewBuilder<tauri::Wry>,
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
) -> Result<Webview, String> {
    // Keep document editing and link/media actions while removing browser chrome
    // from blank preview areas. Page-owned context menus still receive the event.
    let builder = builder.initialization_script(r#"
        document.addEventListener('contextmenu', (event) => {
            const node = event.target;
            if (!(node instanceof Element)) return;
            if (node.closest('input, textarea, [contenteditable], a[href], img, video, audio, .monaco-editor, .cm-editor, .xterm')) return;
            if (window.getSelection()?.toString()) return;
            event.preventDefault();
        });
    "#);
    #[cfg(target_os = "macos")]
    let builder = {
        let (send, receive) = std::sync::mpsc::channel();
        window
            .run_on_main_thread(move || {
                let main_thread =
                    objc2::MainThreadMarker::new().expect("Tauri main-thread callback");
                // Preserve WebKit's platform/version tokens and append browser compatibility
                // plus product identity. Bare WKWebView UAs trigger HTTPS downgrade pages.
                let configuration =
                    unsafe { objc2_web_kit::WKWebViewConfiguration::new(main_thread) };
                let application = objc2_foundation::NSString::from_str(concat!(
                    "Safari Alpha/",
                    env!("CARGO_PKG_VERSION")
                ));
                unsafe {
                    configuration.setApplicationNameForUserAgent(Some(&application));
                }
                let _ = send.send(builder.with_webview_configuration(configuration));
            })
            .map_err(|error| error.to_string())?;
        receive.recv().map_err(|error| error.to_string())?
    };
    window
        .add_child(builder, position, size)
        .map_err(|error| error.to_string())
}
