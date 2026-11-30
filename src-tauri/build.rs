use std::path::{Path, PathBuf};

/// ONNX Runtime for Android (`ort` with `load-dynamic` loads `libonnxruntime.so` at run time):
/// the official package from Maven Central, checked against this digest.
const ORT_ANDROID_VERSION: &str = "1.31.0";
const ORT_ANDROID_SHA256: &str = "72683787a80d0608a3121b967d8e1239aef48286826661c953211626690540a7";

fn main() {
    let target = std::env::var("TARGET").unwrap_or_default();
    if target.contains("android") {
        println!("cargo:rustc-link-arg=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg=-Wl,-z,common-page-size=16384");
        if let Err(e) = android_onnxruntime(&target) {
            panic!("ONNX Runtime for Android: {e}");
        }
    }
    tauri_build::build();
}

/// Puts `libonnxruntime.so` of `ORT_ANDROID_VERSION` into the app's `jniLibs/<abi>/` (ignored
/// by git), downloading the `.aar` once per target directory.
fn android_onnxruntime(target: &str) -> Result<(), String> {
    let abi = match target.split('-').next().unwrap_or_default() {
        "aarch64" => "arm64-v8a",
        "armv7" => "armeabi-v7a",
        "i686" => "x86",
        "x86_64" => "x86_64",
        other => return Err(format!("no ONNX Runtime build for {other}")),
    };
    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").map_err(|e| e.to_string())?);
    let jni = manifest_dir
        .join("gen/android/app/src/main/jniLibs")
        .join(abi);
    let lib = jni.join("libonnxruntime.so");
    let marker = jni.join(".onnxruntime-version");

    // Libraries of the sherpa-onnx engine of earlier versions
    if let Ok(entries) = std::fs::read_dir(&jni) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with("libsherpa-onnx") || name == ".sherpa-onnx-version" {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    if lib.is_file()
        && std::fs::read_to_string(&marker).is_ok_and(|v| v.trim() == ORT_ANDROID_VERSION)
    {
        return Ok(());
    }

    let aar = cache_dir()?.join(format!("onnxruntime-android-{ORT_ANDROID_VERSION}.aar"));
    if !aar.is_file() || sha256(&aar)? != ORT_ANDROID_SHA256 {
        let url = format!(
            "https://repo1.maven.org/maven2/com/microsoft/onnxruntime/onnxruntime-android/{v}/onnxruntime-android-{v}.aar",
            v = ORT_ANDROID_VERSION
        );
        let mut body = ureq::get(&url)
            .call()
            .map_err(|e| format!("download {url}: {e}"))?
            .into_body();
        let bytes = body
            .with_config()
            .limit(256 * 1024 * 1024)
            .read_to_vec()
            .map_err(|e| format!("download {url}: {e}"))?;
        let part = aar.with_extension("aar.part");
        std::fs::write(&part, &bytes).map_err(|e| e.to_string())?;
        if sha256(&part)? != ORT_ANDROID_SHA256 {
            let _ = std::fs::remove_file(&part);
            return Err(format!("{url} does not match the expected SHA-256"));
        }
        std::fs::rename(&part, &aar).map_err(|e| e.to_string())?;
    }

    let file = std::fs::File::open(&aar).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    let mut entry = archive
        .by_name(&format!("jni/{abi}/libonnxruntime.so"))
        .map_err(|e| format!("{abi} library missing from the package: {e}"))?;
    std::fs::create_dir_all(&jni).map_err(|e| e.to_string())?;
    let tmp = jni.join(".libonnxruntime.so.part");
    let mut out = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
    drop(out);
    std::fs::rename(&tmp, &lib).map_err(|e| e.to_string())?;
    std::fs::write(&marker, ORT_ANDROID_VERSION).map_err(|e| e.to_string())?;
    Ok(())
}

/// `target/<triple>/` (shared by profiles), from `OUT_DIR` = `target/<triple>/<profile>/build/<pkg>/out`.
fn cache_dir() -> Result<PathBuf, String> {
    let out = PathBuf::from(std::env::var("OUT_DIR").map_err(|e| e.to_string())?);
    let dir = out.ancestors().nth(4).map(Path::to_path_buf).unwrap_or(out);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn sha256(path: &Path) -> Result<String, String> {
    use sha2::Digest;
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = sha2::Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}
