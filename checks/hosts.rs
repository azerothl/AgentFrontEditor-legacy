#![allow(dead_code)]
#[path = "@OS@/crates/aos-platform/src/catalogue.rs"]
mod catalogue;
#[path = "@OS@/crates/aos-platform/src/module_rt.rs"]
mod module_rt;
use akasha_plugin_api::PluginManifest;
use akasha_plugin_host::WasmPlugin;
use module_rt::{HostCallCtx, HostServices, ModuleRuntime};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
struct Deny;
impl HostServices for Deny {
    fn call(&self, _: &HostCallCtx, _: &str, _: Value) -> Result<Value, String> {
        panic!("unexpected host call")
    }
}
fn main() {
    let root = PathBuf::from(std::env::args().nth(1).unwrap());
    let dir = root.join("akasha/fronteditor");
    let manifest = PluginManifest::load_from_path(&dir.join("manifest.toml")).unwrap();
    assert!(manifest.permissions.is_empty());
    let plugin = WasmPlugin::load(&dir.join(manifest.wasm_path.as_ref().unwrap()))
        .unwrap()
        .with_manifest(manifest);
    let run = |args| {
        let input =
            json!({"tool":"plugin.call","action":null,"plugin_id":"fronteditor","args":args});
        let response = plugin.run(&input.to_string()).unwrap();
        serde_json::from_str::<Value>(&response).unwrap()
    };
    let good = run(json!(["Agrandis", "le", "bouton"]));
    assert_eq!(good["ok"], true);
    assert_eq!(run(json!(["été".repeat(200)]))["ok"], false);
    assert_eq!(run(json!([]))["ok"], false);
    println!("Akasha WasmPlugin accepted/declined: {good}");
    let tmp = tempfile::tempdir().unwrap();
    let mut rt = ModuleRuntime::open(tmp.path(), Arc::new(Deny)).unwrap();
    let source = root.join("akasha-os/fronteditor.aospkg");
    let other = tempfile::tempdir().unwrap();
    std::fs::copy(
        source.join("manifest.yaml"),
        other.path().join("manifest.yaml"),
    )
    .unwrap();
    std::fs::write(other.path().join("module.wasm"), b"invalid").unwrap();
    assert!(matches!(
        rt.install(other.path(), None),
        Err(module_rt::ModuleError::HashMismatch)
    ));
    rt.install(&source, None).unwrap();
    rt.load_ui("fronteditor").unwrap();
    drop(rt);
    let rt = ModuleRuntime::open(tmp.path(), Arc::new(Deny)).unwrap();
    let invoke = |args, actor: &str| {
        rt.invoke(
            "fronteditor",
            "fronteditor.prepare",
            &args,
            actor,
            &[],
            "fe",
        )
    };
    assert_eq!(invoke(json!({}), "human:test").unwrap(), json!({"rows":[]}));
    let request = json!({"request":"Agrandis le bouton"});
    assert!(invoke(request.clone(), "agent:test").is_err());
    let response = invoke(request, "human:test").unwrap();
    assert_eq!(response["rows"][0]["url"], good["url"]);
    assert!(invoke(json!({"request":" "}), "human:test").is_err());
    assert!(invoke(json!({"request":"message","approval":true}), "human:test").is_err());
    println!("OS Preview hash rejection, installed, UI, reopened, accepted/declined, agent denied: {response}");
}
