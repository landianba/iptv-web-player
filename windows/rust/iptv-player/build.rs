use std::path::PathBuf;
use std::process::Command;

fn find_windres() -> Option<PathBuf> {
    if let Ok(v) = std::env::var("WINDRES") {
        let p = PathBuf::from(&v);
        if p.is_file() {
            return Some(p);
        }
    }

    // 当 cargo 配置了 gnu 链接器时，windres 通常与 gcc 在同一 bin 目录下。
    if let Ok(linker) = std::env::var("CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER") {
        if let Some(dir) = PathBuf::from(linker).parent() {
            for name in ["windres.exe", "x86_64-w64-mingw32-windres.exe"] {
                let p = dir.join(name);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }

    // 项目自带 w64devkit 工具链的回退路径（仅本地存在时使用）。
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").ok()?);
    let fallback = manifest_dir
        .join("..")
        .join("..")
        .join("..")
        .join("_work")
        .join("rust")
        .join("w64")
        .join("w64devkit")
        .join("bin")
        .join("windres.exe");
    if fallback.is_file() {
        return Some(fallback);
    }

    for name in ["windres.exe", "x86_64-w64-mingw32-windres.exe", "windres"] {
        if Command::new(name).arg("--version").output().is_ok() {
            return Some(PathBuf::from(name));
        }
    }
    None
}

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=app.rc");
        println!("cargo:rerun-if-changed=assets/icon.ico");
        let out = std::env::var("OUT_DIR").unwrap_or_else(|_| ".".into());
        let obj = format!("{out}/app_res.o");
        let windres = find_windres().expect(
            "windres not found: install w64devkit or set WINDRES so the Windows icon/version resource can be embedded",
        );
        let status = Command::new(&windres)
            .arg("--input")
            .arg("app.rc")
            .arg("--output")
            .arg(&obj)
            .arg("--output-format")
            .arg("coff")
            .status();
        match status {
            Ok(s) if s.success() => println!("cargo:rustc-link-arg={obj}"),
            other => panic!("windres failed: {:?}", other),
        }
    }
}
