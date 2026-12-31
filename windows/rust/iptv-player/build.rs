fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=app.rc");
        println!("cargo:rerun-if-changed=assets/icon.ico");
        let out = std::env::var("OUT_DIR").unwrap_or_else(|_| ".".into());
        let obj = format!("{out}/app_res.o");
        let status = std::process::Command::new("windres")
            .arg("--input").arg("app.rc")
            .arg("--output").arg(&obj)
            .arg("--output-format").arg("coff")
            .status();
        match status {
            Ok(s) if s.success() => println!("cargo:rustc-link-arg={obj}"),
            other => println!("cargo:warning=windres failed: {:?}", other),
        }
    }
}
