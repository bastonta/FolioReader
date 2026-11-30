//! ONNX Runtime plumbing: one environment per process, sessions, tensors in and out.
//!
//! Desktop builds link ONNX Runtime statically (`ort` downloads it at build time). Android loads
//! `libonnxruntime.so`, which `build.rs` puts into the app's `jniLibs` from the official
//! `onnxruntime-android` package.

use ort::environment::Environment;
use ort::session::Session;
use ort::session::builder::GraphOptimizationLevel;
use ort::value::Tensor;
use std::path::Path;
use std::sync::OnceLock;

/// The process's ONNX Runtime environment, kept for the life of the app.
fn environment() -> Result<&'static Environment, String> {
    static ENV: OnceLock<Result<Environment, String>> = OnceLock::new();
    ENV.get_or_init(|| {
        #[cfg(target_os = "android")]
        let builder = ort::init_from("libonnxruntime.so")
            .map_err(|e| format!("ONNX Runtime could not be loaded: {e}"))?;
        #[cfg(not(target_os = "android"))]
        let builder = ort::init();
        builder
            .with_name("folioreader")
            .build()
            .map_err(|e| e.to_string())
    })
    .as_ref()
    .map_err(Clone::clone)
}

pub fn threads() -> usize {
    let cores = std::thread::available_parallelism().map_or(2, |n| n.get());
    let limit = if cfg!(target_os = "android") { 2 } else { 4 };
    cores.clamp(1, limit)
}

pub fn session(path: &Path) -> Result<Session, String> {
    let env = environment()?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Session::builder(env)
        .map_err(|e| e.to_string())?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| e.to_string())?
        .with_intra_threads(threads())
        .map_err(|e| e.to_string())?
        .commit_from_file(path)
        .map_err(|e| format!("{name}: {e}"))
}

pub fn i64_tensor(shape: &[usize], data: Vec<i64>) -> Result<Tensor<i64>, String> {
    Tensor::from_array((shape.to_vec(), data)).map_err(|e| e.to_string())
}

pub fn f32_tensor(shape: &[usize], data: Vec<f32>) -> Result<Tensor<f32>, String> {
    Tensor::from_array((shape.to_vec(), data)).map_err(|e| e.to_string())
}

/// A float output as (shape, data).
pub fn output_f32(
    outputs: &ort::session::SessionOutputs<'_>,
    name: &str,
) -> Result<(Vec<usize>, Vec<f32>), String> {
    let value = outputs
        .get(name)
        .ok_or_else(|| format!("model output {name} missing"))?;
    let (shape, data) = value
        .try_extract_tensor::<f32>()
        .map_err(|e| format!("{name}: {e}"))?;
    Ok((shape.iter().map(|d| *d as usize).collect(), data.to_vec()))
}
