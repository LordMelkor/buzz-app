//! Keeps Buzz's own webviews on the app while letting subframes stay governed
//! by the webview's CSP.
//!
//! A website link the page leaves unhandled, such as a plain or ⌘-click on a
//! link without `target="_blank"` (the opener's click script skips both),
//! would otherwise replace the whole app with that website and leave no way
//! back. Such page navigations open in the system browser instead. Buzz Browser
//! guests are plain Wry webviews outside Tauri's plugin hooks, so they keep
//! their own navigation policy.
//!
//! Tauri's `on_navigation` callback carries only the URL, and Wry invokes it
//! for subframes as well as the main frame on macOS and Linux. macOS wraps
//! Wry's `WKNavigationDelegate` to check `targetFrame` pre-request, falling
//! back to URL-only page blocking if wrapping fails. On Linux, because the
//! `webkit2gtk` bindings do not expose WebKitGTK 2.56's
//! `webkit_navigation_action_get_target_frame_info`, an unhandled page link
//! always sends one GET and waits for response headers (or load failure) before
//! cancelling pre-commit and opening the system browser.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
use url::Url;

pub(crate) fn init() -> TauriPlugin<tauri::Wry> {
    let builder = Builder::new("app-navigation");
    #[cfg(not(target_os = "linux"))]
    let builder = builder.on_navigation(|webview, url| {
        #[cfg(target_os = "macos")]
        if !macos::fallback_active() {
            return true;
        }
        let development = development_origin(webview);
        if allows_navigation(url, development.as_ref(), NavigationTarget::Page) {
            return true;
        }
        open_in_browser(webview.app_handle(), url.as_str());
        false
    });
    #[cfg(target_os = "macos")]
    let builder = builder.on_webview_ready(|webview| {
        let development = development_origin(&webview);
        let app = webview.app_handle().clone();
        if let Err(error) = webview.with_webview(move |platform| {
            macos::install(&platform, development, move |url| {
                open_in_browser(&app, url);
            });
        }) {
            eprintln!("Could not install app navigation guard: {error}");
        }
    });
    #[cfg(target_os = "linux")]
    let builder = builder.on_webview_ready(|webview| {
        let development = development_origin(&webview);
        let app = webview.app_handle().clone();
        if let Err(error) = webview.with_webview(move |platform| {
            linux::install(&platform, development, move |url| {
                open_in_browser(&app, url);
            });
        }) {
            eprintln!("Could not install app navigation guard: {error}");
        }
    });
    builder.build()
}

fn development_origin(webview: &tauri::Webview<tauri::Wry>) -> Option<Url> {
    // Packaged builds keep `devUrl` in their config but never load it.
    webview
        .config()
        .build
        .dev_url
        .clone()
        .filter(|_| tauri::is_dev())
}

fn open_in_browser(app: &tauri::AppHandle<tauri::Wry>, url: &str) {
    if let Err(error) = app.opener().open_url(url, None::<&str>) {
        eprintln!("Could not open a website link in the browser: {error}");
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NavigationTarget {
    Page,
    #[cfg_attr(
        not(any(target_os = "macos", target_os = "linux", test)),
        allow(dead_code)
    )]
    Subframe,
}

/// Whether `url` may load in an app webview. Subframes stay governed by the
/// webview's CSP; page navigations may load only app URLs and non-web schemes.
fn allows_navigation(url: &Url, development: Option<&Url>, target: NavigationTarget) -> bool {
    match target {
        NavigationTarget::Subframe => true,
        NavigationTarget::Page => stays_in_app(url, development),
    }
}

/// Whether `url` may load in an app webview. Websites may not; other schemes
/// (the app's own, `about:`, `blob:`) keep the platform's handling.
fn stays_in_app(url: &Url, development: Option<&Url>) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return true;
    }
    // Windows serves the app from `http(s)://tauri.localhost`.
    (url.host_str() == Some("tauri.localhost") && url.port().is_none())
        || development.is_some_and(|development| development.origin() == url.origin())
}

#[cfg(target_os = "linux")]
mod linux {
    use std::rc::Rc;

    use url::Url;
    use webkit2gtk::glib::object::Cast;
    use webkit2gtk::{
        NavigationPolicyDecision, NavigationPolicyDecisionExt, PolicyDecisionExt,
        PolicyDecisionType, PolicyError, ResponsePolicyDecision, ResponsePolicyDecisionExt,
        URIRequestExt, WebViewExt,
    };

    use super::{allows_navigation, NavigationTarget};

    pub(super) fn install(
        platform: &tauri::webview::PlatformWebview,
        development: Option<Url>,
        open_external: impl Fn(&str) + 'static,
    ) {
        let webview = platform.inner();
        let open_external = Rc::new(open_external);

        {
            let open_external = Rc::clone(&open_external);
            let development = development.clone();
            webview.connect_decide_policy(move |_wv, decision, policy_type| match policy_type {
                PolicyDecisionType::NewWindowAction => {
                    let Some(nav) = decision.dynamic_cast_ref::<NavigationPolicyDecision>() else {
                        return false;
                    };
                    let Some(url) = nav
                        .navigation_action()
                        .and_then(|action| action.request())
                        .and_then(|request| request.uri())
                        .and_then(|raw| Url::parse(raw.as_str()).ok())
                    else {
                        return false;
                    };
                    if allows_navigation(&url, development.as_ref(), NavigationTarget::Page) {
                        return false;
                    }
                    decision.ignore();
                    open_external(url.as_str());
                    true
                }
                PolicyDecisionType::Response => {
                    let Some(resp) = decision.dynamic_cast_ref::<ResponsePolicyDecision>() else {
                        return false;
                    };
                    let Some(url) = resp
                        .request()
                        .and_then(|request| request.uri())
                        .and_then(|raw| Url::parse(raw.as_str()).ok())
                    else {
                        return false;
                    };
                    let target = if resp.is_main_frame_main_resource() {
                        NavigationTarget::Page
                    } else {
                        NavigationTarget::Subframe
                    };
                    if allows_navigation(&url, development.as_ref(), target) {
                        return false;
                    }
                    decision.ignore();
                    open_external(url.as_str());
                    true
                }
                _ => false,
            });
        }

        webview.connect_load_failed(move |_wv, _event, failing_uri, error| {
            // `decision.ignore()` above interrupts the load with this error, and
            // WebKitGTK's default handler shows no error page for it.
            if error.matches(PolicyError::FrameLoadInterruptedByPolicyChange) {
                return false;
            }
            let Ok(failing_url) = Url::parse(failing_uri) else {
                return false;
            };
            if allows_navigation(&failing_url, development.as_ref(), NavigationTarget::Page) {
                return false;
            }
            open_external(failing_url.as_str());
            true
        });
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, Ordering};

    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, ProtocolObject, Sel};
    use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadOnly};
    use objc2_foundation::{MainThreadMarker, NSObject, NSObjectProtocol};
    use objc2_web_kit::{
        WKNavigationAction, WKNavigationActionPolicy, WKNavigationDelegate, WKWebView,
    };
    use url::Url;

    use super::{allows_navigation, NavigationTarget};

    /// Process-wide one-way latch set when wrapping Wry's navigation delegate
    /// fails, switching macOS `.on_navigation` to URL-only page blocking so
    /// page links fail closed rather than replacing the app.
    static FALLBACK_ACTIVE: AtomicBool = AtomicBool::new(false);

    pub(super) fn fallback_active() -> bool {
        FALLBACK_ACTIVE.load(Ordering::Acquire)
    }

    /// Unique address used as the Objective-C associated-object key storing the
    /// proxy on Wry's own navigation delegate.
    static PROXY_KEY: u8 = 0;

    struct ProxyIvars {
        /// Non-owning pointer to Wry's navigation delegate. This proxy is owned
        /// solely as an associated object on `wry`, so `wry` outlives every
        /// callback on this proxy and drops it inside `dealloc` without forming
        /// a cycle through Wry's retained `WKWebView`.
        wry: NonNull<AnyObject>,
        development: Option<Url>,
        open_external: Box<dyn Fn(&str)>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "BuzzAppNavigationDelegate"]
        #[thread_kind = MainThreadOnly]
        #[ivars = ProxyIvars]
        struct AppNavigationDelegate;

        impl AppNavigationDelegate {
            #[unsafe(method(respondsToSelector:))]
            fn responds_to_selector(&self, selector: Sel) -> bool {
                let own: bool = unsafe { msg_send![super(self), respondsToSelector: selector] };
                // SAFETY: `wry` owns this proxy via associated object, so it is live.
                own || unsafe {
                    let wry: &AnyObject = self.ivars().wry.as_ref();
                    msg_send![wry, respondsToSelector: selector]
                }
            }

            #[unsafe(method(forwardingTargetForSelector:))]
            fn forwarding_target(&self, _selector: Sel) -> *mut AnyObject {
                self.ivars().wry.as_ptr()
            }
        }

        unsafe impl NSObjectProtocol for AppNavigationDelegate {}

        unsafe impl WKNavigationDelegate for AppNavigationDelegate {
            #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
            fn decide_policy_for_navigation_action(
                &self,
                webview: &WKWebView,
                action: &WKNavigationAction,
                handler: &block2::Block<dyn Fn(WKNavigationActionPolicy)>,
            ) {
                // Match Wry's order: downloads stay handled by Wry's download delegate.
                let should_download = unsafe {
                    action.respondsToSelector(sel!(shouldPerformDownload))
                        && action.shouldPerformDownload()
                };
                if !should_download {
                    let target = match unsafe { action.targetFrame() } {
                        Some(frame) if !unsafe { frame.isMainFrame() } => {
                            NavigationTarget::Subframe
                        }
                        _ => NavigationTarget::Page,
                    };
                    let url = unsafe {
                        action
                            .request()
                            .URL()
                            .and_then(|url| url.absoluteString())
                    }
                    .and_then(|raw| Url::parse(&raw.to_string()).ok());
                    if let Some(url) = url {
                        if !allows_navigation(&url, self.ivars().development.as_ref(), target) {
                            (self.ivars().open_external)(url.as_str());
                            handler.call((WKNavigationActionPolicy::Cancel,));
                            return;
                        }
                    }
                }
                // SAFETY: `wry` owns this proxy and implements `WKNavigationDelegate`.
                let wry: &AnyObject = unsafe { self.ivars().wry.as_ref() };
                let _: () = unsafe {
                    msg_send![
                        wry,
                        webView: webview,
                        decidePolicyForNavigationAction: action,
                        decisionHandler: handler
                    ]
                };
            }
        }
    );

    pub(super) fn install(
        platform: &tauri::webview::PlatformWebview,
        development: Option<Url>,
        open_external: impl Fn(&str) + 'static,
    ) {
        // SAFETY: Wry's macOS platform webview is a `WKWebView`.
        let webview = unsafe { &*platform.inner().cast::<WKWebView>() };
        if !install_on_webview(webview, development, Box::new(open_external)) {
            FALLBACK_ACTIVE.store(true, Ordering::Release);
            eprintln!("App navigation delegate could not wrap Wry's navigation delegate");
        }
    }

    fn install_on_webview(
        webview: &WKWebView,
        development: Option<Url>,
        open_external: Box<dyn Fn(&str)>,
    ) -> bool {
        let Some(marker) = MainThreadMarker::new() else {
            return false;
        };
        let Some(current) = (unsafe { webview.navigationDelegate() }) else {
            return false;
        };
        let wry_ptr = NonNull::from(current.as_ref());
        let allocated = AppNavigationDelegate::alloc(marker).set_ivars(ProxyIvars {
            wry: wry_ptr,
            development,
            open_external,
        });
        let proxy: Retained<AppNavigationDelegate> = unsafe { msg_send![super(allocated), init] };
        for selector in [
            sel!(webView:decidePolicyForNavigationAction:decisionHandler:),
            sel!(webView:decidePolicyForNavigationResponse:decisionHandler:),
            sel!(webView:didCommitNavigation:),
            sel!(webView:didFinishNavigation:),
        ] {
            if !proxy.respondsToSelector(selector) {
                return false;
            }
        }
        // SAFETY: attaching the proxy to `wry` (not `webview`) ties the proxy's
        // lifetime strictly to `wry` and breaks the retain cycle through Wry's
        // retained `WKWebView`. `webview.navigationDelegate` is weak.
        unsafe {
            objc2::ffi::objc_setAssociatedObject(
                wry_ptr.as_ptr(),
                (&raw const PROXY_KEY).cast::<c_void>(),
                (&*proxy as *const AppNavigationDelegate)
                    .cast::<AnyObject>()
                    .cast_mut(),
                objc2::ffi::OBJC_ASSOCIATION_RETAIN_NONATOMIC,
            );
            webview.setNavigationDelegate(Some(ProtocolObject::from_ref(&*proxy)));
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_app_pages_load_in_app_webviews() {
        let development = Url::parse("http://localhost:1430").unwrap();
        for (url, development, expected) in [
            ("tauri://localhost/", None, true),
            ("tauri://localhost/huddle.html", None, true),
            ("http://tauri.localhost/compute-widget.html", None, true),
            ("https://tauri.localhost/", None, true),
            ("http://localhost:1430/channels", Some(&development), true),
            ("about:blank", None, true),
            ("blob:tauri://localhost/0b6c8d5e", None, true),
            ("mailto:someone@example.org", None, true),
            ("https://github.com/example-org/example/pull/1", None, false),
            ("http://example.org/", None, false),
            ("http://tauri.localhost.example.org/", None, false),
            ("http://tauri.localhost:8080/", None, false),
            ("http://127.0.0.1:1430/", Some(&development), false),
            ("http://localhost:1431/", Some(&development), false),
            // Packaged builds pass no development URL.
            ("http://localhost:1430/", None, false),
        ] {
            let parsed = Url::parse(url).unwrap();
            assert_eq!(stays_in_app(&parsed, development), expected, "{url}");
        }
    }

    #[test]
    fn subframes_are_not_blocked_as_page_navigations() {
        let website = Url::parse("https://example.org/embed/1").unwrap();
        assert!(!allows_navigation(&website, None, NavigationTarget::Page));
        assert!(allows_navigation(
            &website,
            None,
            NavigationTarget::Subframe
        ));
    }
}
