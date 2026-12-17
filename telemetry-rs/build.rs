use std::{env, fs, path::Path};

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut sources = Vec::new();
    for crate_path in [
        "hyperv-bridge", "native", "service-windows", "telemetry-rs",
        "tray-windows/src-tauri", "windows-common", "windows-provenance",
    ] {
        let directory = root.join(crate_path).join("src");
        if directory.is_dir() {
            println!("cargo:rerun-if-changed={}", directory.display());
            collect(root, &directory, &mut sources);
        }
    }
    sources.sort();
    let output = Path::new(&env::var_os("OUT_DIR").unwrap()).join("source-files.rs");
    fs::write(output, format!("&{sources:?}")).unwrap();
}

fn collect(root: &Path, directory: &Path, sources: &mut Vec<String>) {
    for entry in fs::read_dir(directory).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            collect(root, &path, sources);
        } else if kind.is_file() && path.extension().is_some_and(|ext| ext == "rs") {
            let relative = path.strip_prefix(root).unwrap().to_str().unwrap().replace('\\', "/");
            sources.push(format!("executor/{relative}"));
        }
    }
}
