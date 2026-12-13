//! Two hosts, one stateless WASM module. No imports, no WASI, no launch.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};

const CAPACITY: usize = 8192;
const LIMIT: usize = 320; // Leave room for base64 and JSON in Akasha's 600-character result.
static mut BUFFER: [u8; CAPACITY] = [0; CAPACITY];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Akasha {
    tool: String,
    plugin_id: String,
    action: Option<String>,
    args: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Module {
    tool: String,
    args: std::collections::BTreeMap<String, String>,
}

fn prepare(bytes: &[u8], os: bool) -> Result<Value, &'static str> {
    let invalid = "Requête FrontEditor invalide.";
    if !matches!(bytes.iter().find(|c| !c.is_ascii_whitespace()), Some(b'{')) {
        return Err(invalid);
    }
    let text = if os {
        let mut input: Module = serde_json::from_slice(bytes).map_err(|_| invalid)?;
        if input.tool != "fronteditor.prepare" {
            return Err(invalid);
        }
        // Preview reads the table with {} on open. It must not mint a link.
        if input.args.is_empty() {
            return Ok(json!({"ok":true,"result":{"rows":[]}}));
        }
        if input.args.len() != 1 {
            return Err(invalid);
        }
        input.args.remove("request").ok_or(invalid)?
    } else {
        let input: Akasha = serde_json::from_slice(bytes).map_err(|_| invalid)?;
        if input.plugin_id != "fronteditor"
            || input.action.is_some()
            || !matches!(
                input.tool.as_str(),
                "plugin.call" | "plugin_call" | "plugin.fronteditor" | "fronteditor"
            )
        {
            return Err(invalid);
        }
        input.args.join(" ")
    };
    if text.len() > LIMIT
        || text.trim().is_empty()
        || text.chars().any(|c| {
            c.is_control()
                || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
        })
    {
        return Err("Indiquez un texte sur une ligne, 320 octets UTF-8 maximum.");
    }
    let url = format!(
        "http://127.0.0.1:4173/#fronteditor=v1.{}",
        URL_SAFE_NO_PAD.encode(text.trim())
    );
    Ok(if os {
        json!({"ok":true,"result":{"rows":[{"url":url}]}})
    } else {
        json!({"ok":true,"url":url,"status":"draft"})
    })
}

// Both hosts instantiate a fresh, single-threaded guest per call and copy
// the response before dropping it. Input and output use the same fixed slot.
#[no_mangle]
pub extern "C" fn buffer_ptr() -> u32 {
    std::ptr::addr_of_mut!(BUFFER).cast::<u8>() as u32
}

fn reply(len: u32, os: bool) -> u32 {
    let result = if len as usize > CAPACITY {
        Err("Requête trop longue.")
    } else {
        // SAFETY: bounded by BUFFER, no concurrent access or host callbacks.
        let bytes = unsafe { std::slice::from_raw_parts(buffer_ptr() as *const u8, len as usize) };
        prepare(bytes, os)
    };
    let output = result.unwrap_or_else(|error| json!({"ok":false,"error":error}));
    let encoded = output.to_string();
    assert!(encoded.len() <= CAPACITY);
    // SAFETY: serialized output is owned separately and the input borrow ended.
    unsafe {
        std::ptr::copy_nonoverlapping(encoded.as_ptr(), buffer_ptr() as *mut u8, encoded.len())
    };
    encoded.len() as u32
}

#[no_mangle]
pub extern "C" fn run(len: u32) -> u32 {
    reply(len, false)
}

#[no_mangle]
pub extern "C" fn alloc(size: u32) -> u32 {
    if size as usize > CAPACITY {
        u32::MAX
    } else {
        buffer_ptr()
    }
}

#[no_mangle]
pub extern "C" fn invoke(ptr: u32, len: u32) -> u64 {
    let size = reply(if ptr == buffer_ptr() { len } else { 0 }, true);
    (u64::from(buffer_ptr()) << 32) | u64::from(size)
}

#[no_mangle]
pub extern "C" fn dealloc(_ptr: u32, _len: u32) {}
