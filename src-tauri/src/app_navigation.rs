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
//! Wry's `WKNavigationDelegate` to check `targetFrame` pre-request; on Linux
//! with WebKitGTK below 2.56, pre-request target-frame information is
//! unavailable, so an unhandled page link sends one GET and waits for response
//! headers (or load failure) before cancelling pre-commit and opening the
//! system browser.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
use url::Url;

pub(crate) fn init() -> TauriPlugin<tauri::Wry> {
    let builder = Builder::new("app-navigation");
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let builder = builder.on_navigation(|webview, url| {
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

/// Whether a page navigation to `url` may stay in an app webview. Websites may
/// not; other schemes (the app's own, `about:`, `blob:`) keep the platform's
/// handling.
fn stays_in_app(url: &Url, development: Option<&Url>) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return true;
    }
    // Windows serves the app from `http(s)://tauri.localhost`.
    (url.host_str() == Some("tauri.localhost") && url.port().is_none())
        || development.is_some_and(|development| development.origin() == url.origin())
}

#[cfg(any(target_os = "linux", test))]
#[derive(Clone, Debug, Default)]
enum LinuxLoadGuard {
    #[default]
    Idle,
    /// `Response` cancelled a main-frame load and opened `uri` in the system
    /// browser; the matching `load-failed` suppresses WebKit's error page
    /// without opening the browser a second time.
    CancelledInResponse { uri: String },
}

#[cfg(any(target_os = "linux", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LoadFailedAction {
    SuppressErrorPageOnly,
    OpenExternalAndSuppressErrorPage,
    KeepDefault,
}

#[cfg(any(target_os = "linux", test))]
impl LinuxLoadGuard {
    fn on_response(&mut self, url: &Url, development: Option<&Url>, is_main_frame: bool) -> bool {
        let target = if is_main_frame {
            NavigationTarget::Page
        } else {
            NavigationTarget::Subframe
        };
        if allows_navigation(url, development, target) {
            if is_main_frame {
                *self = Self::Idle;
            }
            return true;
        }
        *self = Self::CancelledInResponse {
            uri: url.as_str().to_owned(),
        };
        false
    }

    fn on_load_committed(&mut self) {
        *self = Self::Idle;
    }

    fn on_load_failed(
        &mut self,
        failing_url: &Url,
        development: Option<&Url>,
        is_policy_interrupted: bool,
    ) -> LoadFailedAction {
        let cancelled_here = match std::mem::take(self) {
            Self::CancelledInResponse { uri } => {
                is_policy_interrupted || uri == failing_url.as_str()
            }
            Self::Idle => false,
        };
        if cancelled_here {
            return LoadFailedAction::SuppressErrorPageOnly;
        }
        if !allows_navigation(failing_url, development, NavigationTarget::Page) {
            return LoadFailedAction::OpenExternalAndSuppressErrorPage;
        }
        LoadFailedAction::KeepDefault
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::cell::RefCell;
    use std::rc::Rc;

    use url::Url;
    use webkit2gtk::glib::Cast;
    use webkit2gtk::{
        LoadEvent, NavigationPolicyDecision, NavigationPolicyDecisionExt, PolicyDecisionExt,
        PolicyDecisionType, PolicyError, ResponsePolicyDecision, ResponsePolicyDecisionExt,
        URIRequestExt, WebViewExt,
    };

    use super::{allows_navigation, LinuxLoadGuard, LoadFailedAction, NavigationTarget};

    pub(super) fn install(
        platform: &tauri::webview::PlatformWebview,
        development: Option<Url>,
        open_external: impl Fn(&str) + 'static,
    ) {
        let webview = platform.inner();
        let guard = Rc::new(RefCell::new(LinuxLoadGuard::default()));
        let open_external = Rc::new(open_external);

        {
            let guard = Rc::clone(&guard);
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
                    let allow = guard.borrow_mut().on_response(
                        &url,
                        development.as_ref(),
                        resp.is_main_frame_main_resource(),
                    );
                    if allow {
                        return false;
                    }
                    decision.ignore();
                    open_external(url.as_str());
                    true
                }
                _ => false,
            });
        }

        {
            let guard = Rc::clone(&guard);
            webview.connect_load_changed(move |_wv, event| {
                if matches!(event, LoadEvent::Committed | LoadEvent::Finished) {
                    guard.borrow_mut().on_load_committed();
                }
            });
        }

        webview.connect_load_failed(move |_wv, _event, failing_uri, error| {
            let Ok(failing_url) = Url::parse(failing_uri) else {
                return false;
            };
            let is_policy_interrupted =
                error.matches(PolicyError::FrameLoadInterruptedByPolicyChange);
            match guard.borrow_mut().on_load_failed(
                &failing_url,
                development.as_ref(),
                is_policy_interrupted,
            ) {
                LoadFailedAction::SuppressErrorPageOnly => true,
                LoadFailedAction::OpenExternalAndSuppressErrorPage => {
                    open_external(failing_url.as_str());
                    true
                }
                LoadFailedAction::KeepDefault => false,
            }
        });
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;
    use std::ptr::NonNull;

    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, ProtocolObject, Sel};
    use objc2::{define_class, msg_send, sel, ClassType, DefinedClass, MainThreadOnly};
    use objc2_foundation::{MainThreadMarker, NSObject, NSObjectProtocol};
    use objc2_web_kit::{
        WKNavigationAction, WKNavigationActionPolicy, WKNavigationDelegate, WKWebView,
    };
    use url::Url;

    use super::{allows_navigation, NavigationTarget};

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

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum InstallState {
        Installed,
        AlreadyInstalled,
        Unavailable,
    }

    pub(super) fn install(
        platform: &tauri::webview::PlatformWebview,
        development: Option<Url>,
        open_external: impl Fn(&str) + 'static,
    ) {
        // SAFETY: Wry's macOS platform webview is a `WKWebView`.
        let webview = unsafe { &*platform.inner().cast::<WKWebView>() };
        if install_on_webview(webview, development, Box::new(open_external))
            == InstallState::Unavailable
        {
            eprintln!("App navigation delegate could not wrap Wry's navigation delegate");
        }
    }

    fn install_on_webview(
        webview: &WKWebView,
        development: Option<Url>,
        open_external: Box<dyn Fn(&str)>,
    ) -> InstallState {
        let Some(marker) = MainThreadMarker::new() else {
            return InstallState::Unavailable;
        };
        let Some(current) = (unsafe { webview.navigationDelegate() }) else {
            return InstallState::Unavailable;
        };
        let current_obj: &AnyObject = current.as_ref();
        let is_proxy: bool =
            unsafe { msg_send![current_obj, isKindOfClass: AppNavigationDelegate::class()] };
        if is_proxy {
            return InstallState::AlreadyInstalled;
        }
        let wry_ptr = NonNull::from(current_obj);
        // SAFETY: `wry_ptr` is a valid Objective-C object and `PROXY_KEY` is a unique address.
        let existing = unsafe {
            objc2::ffi::objc_getAssociatedObject(
                wry_ptr.as_ptr(),
                (&raw const PROXY_KEY).cast::<c_void>(),
            )
        };
        if !existing.is_null() {
            // SAFETY: `existing` was stored as an `AppNavigationDelegate` retained by `wry`.
            let proxy = unsafe { &*(existing as *const AppNavigationDelegate) };
            unsafe {
                webview.setNavigationDelegate(Some(ProtocolObject::from_ref(proxy)));
            }
            return InstallState::AlreadyInstalled;
        }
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
                return InstallState::Unavailable;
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
        InstallState::Installed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_app_pages_load_in_app_webviews() {
        let development = Url::parse("http://localhost:1430").unwrap();
        for (url, development, target, expected) in [
            ("tauri://localhost/", None, NavigationTarget::Page, true),
            (
                "tauri://localhost/huddle.html",
                None,
                NavigationTarget::Page,
                true,
            ),
            (
                "http://tauri.localhost/compute-widget.html",
                None,
                NavigationTarget::Page,
                true,
            ),
            (
                "https://tauri.localhost/",
                None,
                NavigationTarget::Page,
                true,
            ),
            (
                "http://localhost:1430/channels",
                Some(&development),
                NavigationTarget::Page,
                true,
            ),
            ("about:blank", None, NavigationTarget::Page, true),
            (
                "blob:tauri://localhost/0b6c8d5e",
                None,
                NavigationTarget::Page,
                true,
            ),
            (
                "mailto:someone@example.org",
                None,
                NavigationTarget::Page,
                true,
            ),
            (
                "https://github.com/example-org/example/pull/1",
                None,
                NavigationTarget::Page,
                false,
            ),
            ("http://example.org/", None, NavigationTarget::Page, false),
            (
                "https://block.github.io/buzz/embed/",
                None,
                NavigationTarget::Page,
                false,
            ),
            (
                "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
                None,
                NavigationTarget::Subframe,
                true,
            ),
            (
                "http://tauri.localhost.example.org/",
                None,
                NavigationTarget::Page,
                false,
            ),
            (
                "http://tauri.localhost:8080/",
                None,
                NavigationTarget::Page,
                false,
            ),
            (
                "http://127.0.0.1:1430/",
                Some(&development),
                NavigationTarget::Page,
                false,
            ),
            (
                "http://localhost:1431/",
                Some(&development),
                NavigationTarget::Page,
                false,
            ),
            // Packaged builds pass no development URL.
            (
                "http://localhost:1430/",
                None,
                NavigationTarget::Page,
                false,
            ),
        ] {
            let parsed = Url::parse(url).unwrap();
            assert_eq!(
                allows_navigation(&parsed, development, target),
                expected,
                "{url} ({target:?})"
            );
        }
    }

    #[test]
    fn linux_load_guard_prevents_double_open_and_catches_network_failures() {
        let mut guard = LinuxLoadGuard::default();
        let embed = Url::parse("https://block.github.io/buzz/embed/").unwrap();
        let website = Url::parse("https://example.org/top-nav").unwrap();
        let app = Url::parse("tauri://localhost/").unwrap();

        // Subframe responses pass without suppressing later main-frame failures.
        assert!(guard.on_response(&embed, None, false));

        // A main-frame website response cancels and suppresses the follow-up
        // policy-interrupted load-failed without opening a second time.
        assert!(!guard.on_response(&website, None, true));
        assert_eq!(
            guard.on_load_failed(&website, None, true),
            LoadFailedAction::SuppressErrorPageOnly
        );

        // Once the cancellation has been consumed, a genuine network or TLS
        // failure on the same URL opens it once and suppresses WebKit's error page.
        assert_eq!(
            guard.on_load_failed(&website, None, false),
            LoadFailedAction::OpenExternalAndSuppressErrorPage
        );

        // A subsequent committed load clears stale cancellation state so a
        // later failure on that URL still opens externally.
        assert!(!guard.on_response(&website, None, true));
        guard.on_load_committed();
        assert_eq!(
            guard.on_load_failed(&website, None, false),
            LoadFailedAction::OpenExternalAndSuppressErrorPage
        );

        // App-URL failures keep WebKit's default behavior.
        assert_eq!(
            guard.on_load_failed(&app, None, false),
            LoadFailedAction::KeepDefault
        );
    }
}
