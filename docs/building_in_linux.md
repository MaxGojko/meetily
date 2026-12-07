## 🐧 Building on Linux

This guide helps you build Meetily on Linux with **automatic GPU acceleration**. The build system detects your hardware and configures the best performance automatically.

---

## Building this fork on Ubuntu

This fork includes a one-command build for Ubuntu/Debian
([`scripts/build-ubuntu.sh`](../scripts/build-ubuntu.sh)) and a GitHub Actions
workflow that runs the same script. Neither needs signing keys or secrets.

### One command (local build)

From anywhere inside the repository clone:

```bash
scripts/build-ubuntu.sh --install-deps            # first run: installs missing apt packages + Rust toolchain
scripts/build-ubuntu.sh --install-deps --install  # ...and installs the resulting .deb
```

The script checks the system packages, picks the acceleration backend, uses the
pinned Rust toolchain (1.99.1, the same pin as upstream CI: Rust 1.100 breaks
`tauri-build` 2.6.1 / `ort-sys` rc.10) without changing your default toolchain,
uses pnpm 9.15.9, builds the `llama-helper` sidecar and the app, and prints the
path of the `.deb` (under `target/release/bundle/deb/`) plus the install command
(`sudo apt install ./target/release/bundle/deb/meetily_<version>_amd64.deb`).
Without `--install-deps` it only checks and prints the `sudo apt install ...`
line for anything missing.

| Flag | Meaning |
| --- | --- |
| `--gpu=auto` (default) | CUDA if an NVIDIA GPU and the CUDA toolkit (`nvcc`) are present, otherwise Vulkan if `libvulkan-dev` + `glslc` are installed, otherwise CPU. The script says loudly when it falls back. |
| `--gpu=cuda` / `vulkan` / `cpu` | Force a backend. Vulkan uses any GPU with a Vulkan driver, including NVIDIA's proprietary driver. |
| `--bundles=deb` (default), `appimage`, `deb,appimage` | Which packages to build. |
| `--install` | Install the `.deb` with `sudo apt install` after building. |
| `--install-deps` | Install missing apt packages, the pinned Rust toolchain and, if needed, rustup. |
| `--debug` | Debug profile (faster to compile, slower to run). |
| `--portable` | Do not tune native code to this CPU (default in CI). Use it if you copy the package to another PC. |
| `--dry-run` | Run the checks and print the build commands without building. |

A release build takes a long time the first time (whisper.cpp, llama.cpp and the
Rust app are compiled) and needs roughly 15-25 GB of disk. Re-runs reuse the
cache in `target/`. The build downloads from crates.io, static.rust-lang.org,
the npm registry, github.com (FFmpeg, AppImage tools), cdn.pyke.io (ONNX
Runtime for Parakeet) and fonts.googleapis.com (Next.js fonts), so it needs
internet access to those hosts.

### NVIDIA GPUs (CUDA)

`--gpu=cuda` (or `auto`) needs the CUDA toolkit; the NVIDIA driver alone is not
enough. On Ubuntu 26.04 NVIDIA's own repository is the recommended source:

```bash
wget https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2604/x86_64/cuda-keyring_1.1-1_all.deb
sudo dpkg -i cuda-keyring_1.1-1_all.deb && sudo apt update
sudo apt install cuda-toolkit
export PATH=/usr/local/cuda/bin:$PATH   # add to ~/.bashrc
```

(On 24.04, use `ubuntu2404` in the URL, or Ubuntu's `nvidia-cuda-toolkit`, which provides CUDA 12.0.)

Notes, partly based on research rather than testing on 26.04:

- Ubuntu 26.04's own `nvidia-cuda-toolkit` package provides CUDA 12.4. CUDA
  releases before 12.9 are reported to fail with glibc 2.41+ (`cospi`/`sinpi`
  "exception specification is incompatible"). The script warns about this
  combination.
- Each CUDA release supports only GCC up to a certain version (12.4-12.6: GCC 13;
  12.8/12.9: GCC 14). If the default `g++` is too new and an older `g++-NN` is
  installed, the script sets `CUDAHOSTCXX` / `CMAKE_CUDA_HOST_COMPILER`
  automatically. Otherwise it tells you which `g++-NN` to install.
- CUDA kernels are built for the GPU reported by `nvidia-smi` (an RTX 4070 Ti
  reports compute capability 8.9, which gives `CMAKE_CUDA_ARCHITECTURES=89`). Export
  `CMAKE_CUDA_ARCHITECTURES` yourself to override this.
- A CUDA build links the CUDA runtime and cuBLAS libraries of the installed
  toolkit, so keep the toolkit installed on the PC that runs the app.
- If CUDA does not work out, `--gpu=vulkan` still runs on the NVIDIA GPU and only
  needs `sudo apt install libvulkan-dev glslc`.

### GitHub Actions alternative (no local toolchain)

The workflow [`build-ubuntu-fork.yml`](../.github/workflows/build-ubuntu-fork.yml)
builds `.deb` and AppImage packages on a GitHub-hosted `ubuntu-26.04` runner:

1. On a fork, enable Actions once: open the **Actions** tab and confirm.
2. Go to **Actions → Build Ubuntu packages (fork) → Run workflow**. Choose the
   backend (default `vulkan`) and the packages.
3. When the run finishes, download the artifact from the run page (it is kept for
   14 days), unzip it, and run `sudo apt install ./meetily_<version>_amd64.deb`.

Pushes to `main` that change app sources also start the workflow. Runners have no
GPU and the result must run on other machines, so CI builds are "portable" (no
host-CPU tuning) and default to Vulkan. A CUDA build from CI would depend on the
runner's CUDA version and cannot be tested there, so build CUDA locally.
Packages built on 26.04 do not install on older Ubuntu releases.

### Updates

The in-app updater still points at the upstream project's releases. If you accept
an in-app update, it replaces this fork's build with upstream's (without this
fork's changes). To update, pull the fork and re-run the script, or run the
workflow again.

---

## 🚀 Quick Start (Recommended for Beginners)

If you're new to building on Linux, start here. These simple commands work for most users:

### 1. Install Basic Dependencies

```bash
# Ubuntu/Debian
sudo apt update
sudo apt install build-essential cmake git

# Fedora/RHEL
sudo dnf install gcc-c++ cmake git

# Arch Linux
sudo pacman -S base-devel cmake git
```

### 2. Build and Run

```bash
# Development mode (with hot reload)
./dev-gpu.sh

# Production build
./build-gpu.sh
```

**That's it!** The scripts automatically detect your GPU and configure acceleration.

### What Happens Automatically?

- ✅ **NVIDIA GPU** → CUDA acceleration (if toolkit installed)
- ✅ **AMD GPU** → ROCm acceleration (if ROCm installed)
- ✅ **No GPU** → Optimized CPU mode (still works great!)

> 💡 **Tip:** If you have an NVIDIA or AMD GPU but want better performance, jump to the [GPU Setup](#-gpu-setup-guides-intermediate) section below.

---

## 🧠 Understanding Auto-Detection

The build scripts (`dev-gpu.sh` and `build-gpu.sh`) orchestrate the entire build process. They first call `scripts/auto-detect-gpu.js` to identify your hardware, then build the `llama-helper` sidecar with the appropriate features, and finally launch the Tauri application.

### Detection Priority

| Priority | Hardware        | What It Checks                                               | Result                  |
| -------- | --------------- | ------------------------------------------------------------ | ----------------------- |
| 1️⃣       | **NVIDIA CUDA** | `nvidia-smi` exists + (`CUDA_PATH` or `nvcc` found)          | `--features cuda`       |
| 2️⃣       | **AMD ROCm**    | `rocm-smi` exists + (`ROCM_PATH` or `hipcc` found)           | `--features hipblas`    |
| 3️⃣       | **Vulkan**      | `vulkaninfo` exists + `VULKAN_SDK` + `BLAS_INCLUDE_DIRS` set | `--features vulkan`     |
| 4️⃣       | **OpenBLAS**    | `BLAS_INCLUDE_DIRS` set                                      | `--features openblas`   |
| 5️⃣       | **CPU-only**    | None of the above                                            | (no features, pure CPU) |

### Common Scenarios

| Your System               | Auto-Detection Result       | Why                          |
| ------------------------- | --------------------------- | ---------------------------- |
| Clean Linux install       | CPU-only                    | No GPU SDK detected          |
| NVIDIA GPU + drivers only | CPU-only                    | CUDA toolkit not installed   |
| NVIDIA GPU + CUDA toolkit | **CUDA acceleration** ✅    | Full detection successful    |
| AMD GPU + ROCm            | **HIPBlas acceleration** ✅ | Full detection successful    |
| Vulkan drivers only       | CPU-only                    | Vulkan SDK + env vars needed |
| Vulkan SDK configured     | **Vulkan acceleration** ✅  | All requirements met         |

> 💡 **Key Insight:** Having GPU drivers alone isn't enough. You need the **development SDK** (CUDA toolkit, ROCm, or Vulkan SDK) for acceleration.

---

## 🔧 GPU Setup Guides (Intermediate)

Want better performance? Follow these guides to enable GPU acceleration.

### 🟢 NVIDIA CUDA Setup

**Prerequisites:** NVIDIA GPU with compute capability 5.0+ (check: `nvidia-smi --query-gpu=compute_cap --format=csv`)

#### Step 1: Install CUDA Toolkit

```bash
# Ubuntu/Debian (CUDA 12.x)
sudo apt install nvidia-driver-550 nvidia-cuda-toolkit

# Verify installation
nvidia-smi          # Shows GPU info
nvcc --version      # Shows CUDA version
```

#### Step 2: Build with CUDA

```bash
# Set your GPU's compute capability
# Example: RTX 3080 = 8.6 → use "86"
# Example: GTX 1080 = 6.1 → use "61"

CMAKE_CUDA_ARCHITECTURES=75 \
CMAKE_CUDA_STANDARD=17 \
CMAKE_POSITION_INDEPENDENT_CODE=ON \
./build-gpu.sh
```

> 💡 **Finding Your Compute Capability:**
>
> ```bash
> nvidia-smi --query-gpu=compute_cap --format=csv
> ```
>
> Convert `7.5` → `75`, `8.6` → `86`, etc.

**Why these flags?**

- `CMAKE_CUDA_ARCHITECTURES`: Optimizes for your specific GPU
- `CMAKE_CUDA_STANDARD=17`: Ensures C++17 compatibility
- `CMAKE_POSITION_INDEPENDENT_CODE=ON`: Fixes linking issues on modern systems

---

### 🔵 Vulkan Setup (Cross-Platform Fallback)

Vulkan works on NVIDIA, AMD, and Intel GPUs. Good choice if CUDA/ROCm don't work.

#### Step 1: Install Vulkan SDK and BLAS

```bash
# Ubuntu/Debian
sudo apt install vulkan-sdk libopenblas-dev

# Fedora
sudo dnf install vulkan-devel openblas-devel

# Arch Linux
sudo pacman -S vulkan-devel openblas
```

#### Step 2: Configure Environment

```bash
# Add to ~/.bashrc or ~/.zshrc
export VULKAN_SDK=/usr
export BLAS_INCLUDE_DIRS=/usr/include/x86_64-linux-gnu

# Apply changes
source ~/.bashrc
```

#### Step 3: Build

```bash
./build-gpu.sh
```

The script will automatically detect Vulkan and build with `--features vulkan`.

---

### 🔴 AMD ROCm Setup (AMD GPUs Only)

**Prerequisites:** AMD GPU with ROCm support (RX 5000+, Radeon VII, etc.)

```bash
# Ubuntu/Debian
# Add ROCm repository (see https://rocm.docs.amd.com for latest)
sudo apt install rocm-smi hipcc

# Set environment
export ROCM_PATH=/opt/rocm

# Verify
rocm-smi            # Shows GPU info
hipcc --version     # Shows ROCm version

# Build
./build-gpu.sh
```

---

## 🎯 Advanced Usage

### Manual Feature Override

Want to force a specific acceleration method? Use the `TAURI_GPU_FEATURE` environment variable with the shell scripts:

```bash
# Force CUDA (ignore auto-detection)
TAURI_GPU_FEATURE=cuda ./dev-gpu.sh
TAURI_GPU_FEATURE=cuda ./build-gpu.sh

# Force Vulkan
TAURI_GPU_FEATURE=vulkan ./dev-gpu.sh
TAURI_GPU_FEATURE=vulkan ./build-gpu.sh

# Force ROCm (HIPBlas)
TAURI_GPU_FEATURE=hipblas ./dev-gpu.sh
TAURI_GPU_FEATURE=hipblas ./build-gpu.sh

# Force CPU-only (for testing)
TAURI_GPU_FEATURE="" ./dev-gpu.sh
TAURI_GPU_FEATURE="" ./build-gpu.sh

# Force OpenBLAS (CPU-optimized)
TAURI_GPU_FEATURE=openblas ./dev-gpu.sh
TAURI_GPU_FEATURE=openblas ./build-gpu.sh
```

### Build Output Location

After successful build:

```
src-tauri/target/release/bundle/appimage/Meetily_<version>_amd64.AppImage
```

---

## 🎙️ Audio device names (PipeWire/PulseAudio)

### System audio requirements

Linux system-audio capture requires a running PulseAudio-compatible server:
either PulseAudio or PipeWire with its PulseAudio compatibility service
(`pipewire-pulse`, called `pipewire-pulseaudio` on Fedora). PipeWire alone is
insufficient. Users already running PulseAudio do not need to install PipeWire.
Minimal or customized installations may omit the compatibility service; see the
[Fedora documentation](https://fedoraproject.org/wiki/Changes/DefaultPipeWire) and
[Debian documentation](https://wiki.debian.org/PipeWire).

If the server cannot be reached, system audio is unavailable. Ensure PulseAudio
or PipeWire’s PulseAudio compatibility service is running.

DEB packages declare `libpulse0` and `libasound2`, alongside `libvulkan1`, as
runtime dependencies. These client libraries do not install or select an audio
server.

On Linux, the **Microphone** and **System Audio** pickers are populated directly
from PulseAudio/PipeWire introspection. The labels you see in Meetily are the
same ones shown by the desktop's native audio settings (KDE, GNOME, etc.).

- **Microphone** lists real input sources (`alsa_input.*`) with their human-readable
  descriptions. Sink monitors are excluded because they appear under **System Audio**.
- **System Audio** lists playback sinks and captures through each sink's monitor
  source, also using the server's own descriptions.

The available entries depend on the **active card profile**, exactly as in the
system settings: a USB headset set to output-only profile will not show up as a
microphone.

If no PulseAudio/`pipewire-pulse` server is reachable, Meetily falls back to a
small whitelist of ALSA microphone endpoints (`default`, `pipewire`, `pulse`).
This fallback does not provide system-audio capture.

If a PulseAudio source or sink list callback fails, Meetily rejects the entire
inventory rather than using an empty or partial list as evidence of device loss
or a reason to select ALSA fallback. The device monitor retains its previous
snapshot until a successful poll.

### Recording device selection

Default Microphone and Default System Audio follow changes to the OS default
while recording, checked approximately every two seconds. Explicit device
selections stay pinned until unavailable. An unavailable microphone port is
treated as device loss; unknown port availability remains usable. Automatic
fallback preserves the saved selection and stays fixed for that meeting.
Switching between speakers and headphones on the same output device does not
require restarting system-audio capture.

---

## 🧭 Troubleshooting

### "CUDA toolkit not found"

- **Fix:** Install `nvidia-cuda-toolkit` or set `CUDA_PATH` environment variable
- **Check:** `nvcc --version` should work

### "Vulkan detected but missing dependencies"

- **Fix:** Set both `VULKAN_SDK` and `BLAS_INCLUDE_DIRS` environment variables
- **Example:**
  ```bash
  export VULKAN_SDK=/usr
  export BLAS_INCLUDE_DIRS=/usr/include/x86_64-linux-gnu
  ```

### "AppImage build stripping symbols"

- **Fix:** Already handled! `build-gpu.sh` sets `NO_STRIP=true` automatically
- **Why:** Prevents runtime errors from missing symbols

### Build works but no GPU acceleration

- **Check detection:** Look at the build output for GPU detection messages
- **Verify:** `nvidia-smi` (NVIDIA) or `rocm-smi` (AMD) should work
- **Missing SDK:** Install the development toolkit, not just drivers

---

## 📊 Technical Reference

### Complete Feature Matrix

| Mode     | Feature Flag          | Requirements                                      | Acceleration  | Speed Boost   |
| -------- | --------------------- | ------------------------------------------------- | ------------- | ------------- |
| CUDA     | `--features cuda`     | `nvidia-smi` + (`CUDA_PATH` or `nvcc`)            | GPU           | 5-10x         |
| ROCm     | `--features hipblas`  | `rocm-smi` + (`ROCM_PATH` or `hipcc`)             | GPU           | 4-8x          |
| Vulkan   | `--features vulkan`   | `vulkaninfo` + `VULKAN_SDK` + `BLAS_INCLUDE_DIRS` | GPU           | 3-6x          |
| OpenBLAS | `--features openblas` | `BLAS_INCLUDE_DIRS`                               | CPU-optimized | 1.5-2x        |
| CPU      | (none)                | (none)                                            | CPU-only      | 1x (baseline) |

### Build Scripts Internals

Both `dev-gpu.sh` and `build-gpu.sh` work the same way:

1. **Detect location:** Find `package.json` (works from project root or `frontend/`)
2. **Choose package manager:** Prefer `pnpm`, fallback to `npm`
3. **Call npm script:** Run `tauri:dev` or `tauri:build`
4. **Auto-detect GPU:** The npm script calls `scripts/tauri-auto.js`
5. **Feature selection:** `scripts/auto-detect-gpu.js` checks hardware
6. **Build with features:** Tauri builds with detected `--features` flag

### Environment Variables Reference

| Variable                          | Purpose                             | Example                         |
| --------------------------------- | ----------------------------------- | ------------------------------- |
| `CUDA_PATH`                       | CUDA installation directory         | `/usr/local/cuda`               |
| `ROCM_PATH`                       | ROCm installation directory         | `/opt/rocm`                     |
| `VULKAN_SDK`                      | Vulkan SDK directory                | `/usr`                          |
| `BLAS_INCLUDE_DIRS`               | BLAS headers location               | `/usr/include/x86_64-linux-gnu` |
| `CMAKE_CUDA_ARCHITECTURES`        | GPU compute capability              | `75` (for compute 7.5)          |
| `CMAKE_CUDA_STANDARD`             | C++ standard for CUDA               | `17`                            |
| `CMAKE_POSITION_INDEPENDENT_CODE` | Enable PIC for linking              | `ON`                            |
| `NO_STRIP`                        | Prevent symbol stripping (AppImage) | `true`                          |

---

## ✅ Complete Example Builds

### NVIDIA GPU (CUDA)

```bash
# Install
sudo apt install nvidia-driver-550 nvidia-cuda-toolkit

# Verify
nvidia-smi --query-gpu=compute_cap --format=csv

# Build (adjust architecture for your GPU)
CMAKE_CUDA_ARCHITECTURES=86 \ # (86 may change in your case)
CMAKE_CUDA_STANDARD=17 \
CMAKE_POSITION_INDEPENDENT_CODE=ON \
./build-gpu.sh
```

### AMD GPU (ROCm)

```bash
# Install ROCm (see AMD docs for your distro)
sudo apt install rocm-smi hipcc
export ROCM_PATH=/opt/rocm

# Build
./build-gpu.sh
```

### Any GPU (Vulkan)

```bash
# Install
sudo apt install vulkan-sdk libopenblas-dev

# Configure
export VULKAN_SDK=/usr
export BLAS_INCLUDE_DIRS=/usr/include/x86_64-linux-gnu

# Build
./build-gpu.sh
```

### No GPU (CPU-only)

```bash
# Just build - works out of the box
./build-gpu.sh
```

---

**Need help?** Open an issue on GitHub with your GPU type, distro, and the output from `./build-gpu.sh`.
