use std::{
    ffi::{CStr, CString},
    sync::OnceLock,
};
use tauri::{AppHandle, Emitter};

static APP: OnceLock<AppHandle> = OnceLock::new();

extern "C" {
    fn coagent_notifications_install();
    fn coagent_set_dock_badge(unread: usize);
    fn coagent_notifications_authorize();
    fn coagent_notifications_show(
        project: *const std::ffi::c_char,
        title: *const std::ffi::c_char,
        body: *const std::ffi::c_char,
    );
}

pub fn install(app: &AppHandle) {
    let _ = APP.set(app.clone());
    unsafe { coagent_notifications_install() };
}

pub fn set_dock_badge(unread: usize) {
    unsafe { coagent_set_dock_badge(unread) }
}

pub fn authorize() {
    unsafe { coagent_notifications_authorize() }
}

pub fn show(project: &str, title: &str, body: &str) {
    let project = c_string(project);
    let title = c_string(title);
    let body = c_string(body);
    unsafe { coagent_notifications_show(project.as_ptr(), title.as_ptr(), body.as_ptr()) };
}

fn c_string(value: &str) -> CString {
    CString::new(value.replace('\0', "�")).expect("replacement contains no NUL")
}

#[no_mangle]
pub extern "C" fn coagent_notifications_alerts_error(message: *const std::ffi::c_char) {
    let Some(app) = APP.get() else { return };
    let message = unsafe { CStr::from_ptr(message) }
        .to_string_lossy()
        .into_owned();
    let _ = app.emit_to("main", "alerts-error", message);
}

#[no_mangle]
pub extern "C" fn coagent_notifications_tapped(project: *const std::ffi::c_char) {
    let Some(app) = APP.get() else { return };
    let project = unsafe { CStr::from_ptr(project) }
        .to_string_lossy()
        .into_owned();
    crate::reveal(app);
    let _ = app.emit_to("main", "show-project", project);
}
