use crate::error::{HelperError, Result};
use crate::json::Value;
use crate::protocol::json_escape;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use std::collections::BTreeMap;
use std::cell::RefCell;
use std::ffi::c_void;
use std::io::{self, Write};
use std::mem::{size_of, zeroed};
use std::ptr::null;
use std::rc::Rc;
use windows_sys::Win32::Foundation::{LPARAM, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    CreateCompatibleBitmap, CreateCompatibleDC, CreateDCW, DeleteDC, DeleteObject, GetDIBits,
    SelectObject, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
    DIB_RGB_COLORS, GDI_ERROR, HALFTONE, HBITMAP, HDC, HGDIOBJ, SRCCOPY,
};
use windows_sys::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetLastInputInfo, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, LASTINPUTINFO,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_MOVE_NOCOALESCE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VK_BACK, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE, VK_F1,
    VK_HOME, VK_LEFT, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB,
    VK_UP,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetSystemMetrics, GetWindowRect,
    GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, SetForegroundWindow, ShowWindow,
    SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE,
};

const MAX_WINDOWS: usize = 128;
const MAX_TEXT_CHARS: usize = 4_096;
const MAX_SCREENSHOT_BYTES: usize = 12 * 1024 * 1024;
const MAX_INPUT_TEXT_CHARS: usize = 16_384;
const DESKTOP_ACTION_ERROR: &str = "DESKTOP_ACTION_FAILED";
const DESKTOP_CAPTURE_ERROR: &str = "DESKTOP_CAPTURE_FAILED";

struct OwnedDc(HDC);
struct OwnedBitmap(HBITMAP);
struct SelectedBitmap<'a> {
    dc: &'a OwnedDc,
    previous: HGDIOBJ,
}

impl Drop for OwnedDc {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { DeleteDC(self.0) };
        }
    }
}

impl Drop for OwnedBitmap {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { DeleteObject(self.0) };
        }
    }
}

impl<'a> SelectedBitmap<'a> {
    fn new(dc: &'a OwnedDc, bitmap: HBITMAP) -> Result<Self> {
        let previous = unsafe { SelectObject(dc.0, bitmap) };
        if previous.is_null() {
            return Err(HelperError::win32(DESKTOP_CAPTURE_ERROR, unsafe {
                windows_sys::Win32::Foundation::GetLastError()
            }));
        }
        Ok(Self { dc, previous })
    }
}

impl Drop for SelectedBitmap<'_> {
    fn drop(&mut self) {
        unsafe { SelectObject(self.dc.0, self.previous) };
    }
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

fn win32_error(subcode: &'static str) -> HelperError {
    HelperError::win32(subcode, unsafe { windows_sys::Win32::Foundation::GetLastError() })
}

fn string_field<'a>(object: &'a BTreeMap<String, Value>, name: &str) -> Option<&'a str> {
    match object.get(name) {
        Some(Value::String(value)) => Some(value),
        _ => None,
    }
}

fn integer_field(object: &BTreeMap<String, Value>, name: &str) -> Option<i64> {
    match object.get(name) {
        Some(Value::Integer(value)) => Some(*value),
        _ => None,
    }
}

fn required_string<'a>(object: &'a BTreeMap<String, Value>, name: &str) -> Result<&'a str> {
    string_field(object, name).ok_or_else(|| HelperError::protocol("HELPER_INVALID_FRAME"))
}

fn required_integer(object: &BTreeMap<String, Value>, name: &str) -> Result<i64> {
    integer_field(object, name).ok_or_else(|| HelperError::protocol("HELPER_INVALID_FRAME"))
}

fn bounded_integer(object: &BTreeMap<String, Value>, name: &str, min: i64, max: i64) -> Result<i64> {
    let value = required_integer(object, name)?;
    if value < min || value > max {
        return Err(HelperError::protocol("HELPER_INVALID_FRAME"));
    }
    Ok(value)
}

fn set_per_monitor_dpi_awareness() {
    unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
}

pub fn capability() -> String {
    set_per_monitor_dpi_awareness();
    r#"{"ok":true,"platform":"windows","arch":"x64","capabilities":["screenshot","windows","pointer","keyboard"]}"#.into()
}

pub fn input_status() -> Result<String> {
    let mut info: LASTINPUTINFO = unsafe { zeroed() };
    info.cbSize = size_of::<LASTINPUTINFO>() as u32;
    if unsafe { GetLastInputInfo(&mut info) } == 0 {
        return Err(win32_error(DESKTOP_ACTION_ERROR));
    }
    let now = unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount() };
    Ok(format!(
        r#"{{"ok":true,"lastInputTick":{},"nowTick":{}}}"#,
        info.dwTime, now
    ))
}

#[repr(C)]
struct WindowCollector {
    windows: Vec<(isize, String, u32, RECT, bool)>,
}

unsafe extern "system" fn enum_windows_callback(hwnd: *mut c_void, lparam: LPARAM) -> windows_sys::core::BOOL {
    let collector = unsafe { &mut *(lparam as *mut WindowCollector) };
    if collector.windows.len() >= MAX_WINDOWS || unsafe { IsWindowVisible(hwnd) } == 0 {
        return 1;
    }
    let mut title = [0_u16; MAX_TEXT_CHARS];
    let length = unsafe { GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32) };
    if length <= 0 {
        return 1;
    }
    let mut rect: RECT = unsafe { zeroed() };
    if unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
        return 1;
    }
    let mut pid = 0_u32;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    let foreground = hwnd == unsafe { GetForegroundWindow() };
    let title = String::from_utf16(&title[..length as usize])
        .unwrap_or_else(|_| "Untitled window".to_string());
    collector.windows.push((hwnd as isize, title, pid, rect, foreground));
    1
}

fn window_list_json(windows: Vec<(isize, String, u32, RECT, bool)>) -> String {
    let mut output = String::from(r#"{"ok":true,"windows":["#);
    for (index, (handle, title, pid, rect, foreground)) in windows.into_iter().enumerate() {
        if index > 0 {
            output.push(',');
        }
        output.push_str(&format!(
            r#"{{"handle":{},"title":{},"pid":{},"foreground":{},"bounds":{{"x":{},"y":{},"width":{},"height":{}}}}}"#,
            handle,
            json_escape(&title),
            pid,
            foreground,
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
        ));
    }
    output.push_str("]}");
    output
}

pub fn list_windows() -> Result<String> {
    let mut collector = WindowCollector { windows: Vec::new() };
    let ok = unsafe {
        EnumWindows(
            Some(enum_windows_callback),
            &mut collector as *mut WindowCollector as LPARAM,
        )
    };
    if ok == 0 {
        return Err(win32_error(DESKTOP_ACTION_ERROR));
    }
    Ok(window_list_json(collector.windows))
}

pub fn focus_window(handle: i64) -> Result<String> {
    if handle <= 0 || handle > isize::MAX as i64 {
        return Err(HelperError::protocol("HELPER_INVALID_FRAME"));
    }
    let hwnd = handle as *mut c_void;
    if unsafe { IsWindowVisible(hwnd) } == 0 {
        return Err(HelperError::protocol("DESKTOP_WINDOW_NOT_FOUND"));
    }
    unsafe { ShowWindow(hwnd, SW_RESTORE) };
    if unsafe { SetForegroundWindow(hwnd) } == 0 {
        return Err(win32_error(DESKTOP_ACTION_ERROR));
    }
    Ok(r#"{"ok":true}"#.into())
}

fn virtual_screen_rect() -> Result<RECT> {
    let left = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let top = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
    let height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };
    if width <= 0 || height <= 0 {
        return Err(HelperError::protocol(DESKTOP_CAPTURE_ERROR));
    }
    Ok(RECT {
        left,
        top,
        right: left + width,
        bottom: top + height,
    })
}

pub fn screenshot(max_width: i64, max_height: i64) -> Result<String> {
    set_per_monitor_dpi_awareness();
    let screen = virtual_screen_rect()?;
    let screen_width = screen.right - screen.left;
    let screen_height = screen.bottom - screen.top;
    let max_width = max_width.clamp(320, 3_840) as i32;
    let max_height = max_height.clamp(240, 2_160) as i32;
    let scale = (max_width as f64 / screen_width as f64)
        .min(max_height as f64 / screen_height as f64)
        .min(1.0);
    let width = ((screen_width as f64 * scale).round() as i32).max(1);
    let height = ((screen_height as f64 * scale).round() as i32).max(1);
    let display = wide("DISPLAY");
    let screen_dc = OwnedDc(unsafe {
        CreateDCW(display.as_ptr(), null(), null(), null())
    });
    if screen_dc.0.is_null() {
        return Err(win32_error(DESKTOP_CAPTURE_ERROR));
    }
    let memory_dc = OwnedDc(unsafe { CreateCompatibleDC(screen_dc.0) });
    if memory_dc.0.is_null() {
        return Err(win32_error(DESKTOP_CAPTURE_ERROR));
    }
    let bitmap = OwnedBitmap(unsafe { CreateCompatibleBitmap(screen_dc.0, width, height) });
    if bitmap.0.is_null() {
        return Err(win32_error(DESKTOP_CAPTURE_ERROR));
    }
    let _selected = SelectedBitmap::new(&memory_dc, bitmap.0)?;
    if unsafe { SetStretchBltMode(memory_dc.0, HALFTONE) } == GDI_ERROR {
        return Err(win32_error(DESKTOP_CAPTURE_ERROR));
    }
    if unsafe {
        StretchBlt(
            memory_dc.0,
            0,
            0,
            width,
            height,
            screen_dc.0,
            0,
            0,
            screen_width,
            screen_height,
            SRCCOPY,
        )
    } == 0
    {
        return Err(win32_error(DESKTOP_CAPTURE_ERROR));
    }

    let mut info: BITMAPINFO = unsafe { zeroed() };
    info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
    info.bmiHeader.biWidth = width;
    info.bmiHeader.biHeight = height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    let mut bgra = vec![0_u8; width as usize * height as usize * 4];
    let copied = unsafe {
        GetDIBits(
            memory_dc.0,
            bitmap.0,
            0,
            height as u32,
            bgra.as_mut_ptr().cast::<c_void>(),
            &mut info,
            DIB_RGB_COLORS,
        )
    };
    if copied != height {
        return Err(win32_error(DESKTOP_CAPTURE_ERROR));
    }
    let mut rgb = Vec::with_capacity(width as usize * height as usize * 3);
    for row in (0..height as usize).rev() {
        let start = row * width as usize * 4;
        for pixel in bgra[start..start + width as usize * 4].chunks_exact(4) {
            rgb.push(pixel[2]);
            rgb.push(pixel[1]);
            rgb.push(pixel[0]);
        }
    }
    let buffer = Rc::new(RefCell::new(Vec::new()));
    let mut encoder = png::Encoder::new(SharedWriter(buffer.clone()), width as u32, height as u32);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder
        .write_header()
        .map_err(|_| HelperError::protocol(DESKTOP_CAPTURE_ERROR))?;
    writer
        .write_image_data(&rgb)
        .map_err(|_| HelperError::protocol(DESKTOP_CAPTURE_ERROR))?;
    writer
        .finish()
        .map_err(|_| HelperError::protocol(DESKTOP_CAPTURE_ERROR))?;
    let bytes = buffer.borrow().clone();
    if bytes.len() > MAX_SCREENSHOT_BYTES {
        return Err(HelperError::protocol("DESKTOP_RESULT_TOO_LARGE"));
    }
    Ok(format!(
        r#"{{"ok":true,"mime":"image/png","width":{width},"height":{height},"base64":{}}}"#,
        json_escape(&BASE64.encode(bytes))
    ))
}

fn send_inputs(inputs: &[INPUT]) -> Result<()> {
    if inputs.is_empty() {
        return Ok(());
    }
    let inserted = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32) };
    if inserted as usize != inputs.len() {
        return Err(win32_error(DESKTOP_ACTION_ERROR));
    }
    Ok(())
}

fn mouse_input(dx: i32, dy: i32, flags: u32, mouse_data: u32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn absolute_point(x: i64, y: i64) -> Result<(i32, i32)> {
    let screen = virtual_screen_rect()?;
    if x < screen.left as i64 || x >= screen.right as i64 || y < screen.top as i64 || y >= screen.bottom as i64 {
        return Err(HelperError::protocol("HELPER_INVALID_FRAME"));
    }
    let width = screen.right - screen.left;
    let height = screen.bottom - screen.top;
    let dx = ((x - screen.left as i64) * 65_535 / (width as i64 - 1).max(1)) as i32;
    let dy = ((y - screen.top as i64) * 65_535 / (height as i64 - 1).max(1)) as i32;
    Ok((dx, dy))
}

fn move_pointer(x: i64, y: i64) -> Result<()> {
    let (dx, dy) = absolute_point(x, y)?;
    send_inputs(&[mouse_input(
        dx,
        dy,
        MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE,
        0,
    )])
}

fn click_pointer(x: i64, y: i64, right: bool, double: bool) -> Result<()> {
    move_pointer(x, y)?;
    let (down, up) = if right {
        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
    } else {
        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
    };
    let (dx, dy) = absolute_point(x, y)?;
    for _ in 0..if double { 2 } else { 1 } {
        send_inputs(&[
            mouse_input(dx, dy, down, 0),
            mouse_input(dx, dy, up, 0),
        ])?;
    }
    Ok(())
}

fn drag_pointer(x: i64, y: i64, to_x: i64, to_y: i64) -> Result<()> {
    move_pointer(x, y)?;
    let (start_x, start_y) = absolute_point(x, y)?;
    let (end_x, end_y) = absolute_point(to_x, to_y)?;
    send_inputs(&[mouse_input(start_x, start_y, MOUSEEVENTF_LEFTDOWN, 0)])?;
    for step in 1..=12 {
        let dx = start_x + (end_x - start_x) * step / 12;
        let dy = start_y + (end_y - start_y) * step / 12;
        send_inputs(&[mouse_input(
            dx,
            dy,
            MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE,
            0,
        )])?;
    }
    send_inputs(&[mouse_input(end_x, end_y, MOUSEEVENTF_LEFTUP, 0)])?;
    Ok(())
}

fn scroll_pointer(x: i64, y: i64, delta_x: i64, delta_y: i64) -> Result<()> {
    move_pointer(x, y)?;
    let (dx, dy) = absolute_point(x, y)?;
    if delta_y != 0 {
        let amount = (delta_y.clamp(-10, 10) * 120) as u32;
        send_inputs(&[mouse_input(dx, dy, MOUSEEVENTF_WHEEL, amount)])?;
    }
    if delta_x != 0 {
        let amount = (delta_x.clamp(-10, 10) * 120) as u32;
        send_inputs(&[mouse_input(
            dx,
            dy,
            MOUSEEVENTF_WHEEL | 0x1_000,
            amount,
        )])?;
    }
    Ok(())
}

fn keyboard_input(vk: u16, scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn type_text(text: &str) -> Result<()> {
    if text.chars().count() > MAX_INPUT_TEXT_CHARS {
        return Err(HelperError::protocol("DESKTOP_INPUT_TOO_LARGE"));
    }
    for unit in text.encode_utf16() {
        send_inputs(&[
            keyboard_input(0, unit, KEYEVENTF_UNICODE),
            keyboard_input(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
        ])?;
    }
    Ok(())
}

fn named_key(name: &str) -> Result<(u16, bool)> {
    let upper = name.to_ascii_uppercase();
    let key = match upper.as_str() {
        "ENTER" | "RETURN" => VK_RETURN,
        "TAB" => VK_TAB,
        "ESCAPE" | "ESC" => VK_ESCAPE,
        "BACKSPACE" => VK_BACK,
        "DELETE" | "DEL" => VK_DELETE,
        "UP" | "ARROWUP" => VK_UP,
        "DOWN" | "ARROWDOWN" => VK_DOWN,
        "LEFT" | "ARROWLEFT" => VK_LEFT,
        "RIGHT" | "ARROWRIGHT" => VK_RIGHT,
        "HOME" => VK_HOME,
        "END" => VK_END,
        "PAGEUP" | "PRIOR" => VK_PRIOR,
        "PAGEDOWN" | "NEXT" => VK_NEXT,
        "SPACE" => VK_SPACE,
        _ if upper.len() == 1 && upper.as_bytes()[0].is_ascii_alphanumeric() => {
            return Ok((upper.as_bytes()[0] as u16, false));
        }
        _ if upper.starts_with('F') && upper.len() > 1 => {
            let number = upper[1..].parse::<u16>().map_err(|_| HelperError::protocol("HELPER_INVALID_FRAME"))?;
            if !(1..=12).contains(&number) {
                return Err(HelperError::protocol("HELPER_INVALID_FRAME"));
            }
            return Ok((VK_F1 + number - 1, false));
        }
        _ => return Err(HelperError::protocol("HELPER_INVALID_FRAME")),
    };
    let extended = matches!(key, VK_UP | VK_DOWN | VK_LEFT | VK_RIGHT | VK_HOME | VK_END | VK_PRIOR | VK_NEXT | VK_DELETE);
    Ok((key, extended))
}

fn modifier_key(name: &str) -> Option<u16> {
    match name {
        "shift" => Some(VK_SHIFT),
        "control" | "ctrl" => Some(windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_CONTROL),
        "alt" => Some(windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_MENU),
        "meta" | "win" => Some(windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_LWIN),
        _ => None,
    }
}

fn press_key(name: &str, modifiers: &[String]) -> Result<()> {
    let (key, extended) = named_key(name)?;
    let mut pressed = Vec::new();
    for modifier in modifiers {
        let vk = modifier_key(modifier).ok_or_else(|| HelperError::protocol("HELPER_INVALID_FRAME"))?;
        pressed.push(vk);
        send_inputs(&[keyboard_input(vk, 0, 0)])?;
    }
    let flags = if extended { KEYEVENTF_EXTENDEDKEY } else { 0 };
    send_inputs(&[
        keyboard_input(key, 0, flags),
        keyboard_input(key, 0, flags | KEYEVENTF_KEYUP),
    ])?;
    for vk in pressed.into_iter().rev() {
        send_inputs(&[keyboard_input(vk, 0, KEYEVENTF_KEYUP)])?;
    }
    Ok(())
}

fn pointer_action(object: &BTreeMap<String, Value>) -> Result<String> {
    let action = required_string(object, "action")?;
    let x = bounded_integer(object, "x", -32_768, 32_767)?;
    let y = bounded_integer(object, "y", -32_768, 32_767)?;
    match action {
        "move" => move_pointer(x, y)?,
        "click" => click_pointer(x, y, false, false)?,
        "double_click" => click_pointer(x, y, false, true)?,
        "right_click" => click_pointer(x, y, true, false)?,
        "drag" => {
            let to_x = bounded_integer(object, "toX", -32_768, 32_767)?;
            let to_y = bounded_integer(object, "toY", -32_768, 32_767)?;
            drag_pointer(x, y, to_x, to_y)?;
        }
        "scroll" => {
            let delta_x = integer_field(object, "deltaX").unwrap_or(0).clamp(-10, 10);
            let delta_y = integer_field(object, "deltaY").unwrap_or(0).clamp(-10, 10);
            scroll_pointer(x, y, delta_x, delta_y)?;
        }
        _ => return Err(HelperError::protocol("HELPER_INVALID_FRAME")),
    }
    Ok(r#"{"ok":true}"#.into())
}

fn input_action(object: &BTreeMap<String, Value>) -> Result<String> {
    match required_string(object, "action")? {
        "type" => type_text(required_string(object, "text")?)?,
        "key" => {
            let modifiers = match object.get("modifiers") {
                Some(Value::Array(values)) => values
                    .iter()
                    .map(|value| match value {
                        Value::String(value) => Ok(value.clone()),
                        _ => Err(HelperError::protocol("HELPER_INVALID_FRAME")),
                    })
                    .collect::<Result<Vec<_>>>()?,
                None => Vec::new(),
                _ => return Err(HelperError::protocol("HELPER_INVALID_FRAME")),
            };
            press_key(required_string(object, "key")?, &modifiers)?;
        }
        _ => return Err(HelperError::protocol("HELPER_INVALID_FRAME")),
    }
    Ok(r#"{"ok":true}"#.into())
}

pub fn run(request: Value) -> Result<String> {
    let object = request.object()?;
    match required_string(&object, "action")? {
        "capability" => Ok(capability()),
        "input_status" => input_status(),
        "list_windows" => list_windows(),
        "focus_window" => focus_window(required_integer(&object, "handle")?),
        "screenshot" => {
            let max_width = integer_field(&object, "maxWidth").unwrap_or(1_920);
            let max_height = integer_field(&object, "maxHeight").unwrap_or(1_080);
            screenshot(max_width, max_height)
        }
        "pointer" => {
            let pointer = object
                .get("pointer")
                .cloned()
                .ok_or_else(|| HelperError::protocol("HELPER_INVALID_FRAME"))?
                .object()?;
            pointer_action(&pointer)
        }
        "input" => {
            let input = object
                .get("input")
                .cloned()
                .ok_or_else(|| HelperError::protocol("HELPER_INVALID_FRAME"))?
                .object()?;
            input_action(&input)
        }
        _ => Err(HelperError::protocol("HELPER_INVALID_FRAME")),
    }
}

struct SharedWriter(Rc<RefCell<Vec<u8>>>);

impl Write for SharedWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.borrow_mut().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json;

    #[test]
    fn named_keys_cover_navigation_function_keys_and_reject_unknown_names() {
        assert_eq!(named_key("Enter").unwrap(), (VK_RETURN, false));
        assert_eq!(named_key("arrowleft").unwrap(), (VK_LEFT, true));
        assert_eq!(named_key("F12").unwrap(), (VK_F1 + 11, false));
        assert_eq!(named_key("a").unwrap(), (b'A' as u16, false));
        assert!(named_key("F13").is_err());
        assert!(named_key("not-a-key").is_err());
    }

    #[test]
    fn capability_protocol_is_fixed_and_contains_no_surface_details() {
        let value = json::parse(capability().as_bytes()).unwrap();
        let object = value.object().unwrap();
        assert_eq!(string_field(&object, "platform"), Some("windows"));
        assert_eq!(string_field(&object, "arch"), Some("x64"));
        assert!(object.contains_key("capabilities"));
    }
}
