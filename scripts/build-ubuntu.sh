#!/usr/bin/env bash
# =============================================================================
# build-ubuntu.sh - build Meetily from source on Ubuntu/Debian, in one command.
#
#   scripts/build-ubuntu.sh                      # check deps, auto-pick GPU, build a .deb
#   scripts/build-ubuntu.sh --install-deps       # also apt-install missing packages
#   scripts/build-ubuntu.sh --install-deps --install   # ...and install the .deb
#
# What it does, in order:
#   1. Checks the system packages the app needs (and installs them with
#      --install-deps; without it, prints the exact `sudo apt install ...` line).
#   2. Picks the transcription/LLM acceleration backend (--gpu=auto|cuda|vulkan|cpu).
#   3. Makes sure the pinned Rust toolchain, Node.js >= 20 and pnpm 9.15.9 are
#      available, without changing your default Rust toolchain.
#   4. Installs the frontend dependencies (pnpm install --frozen-lockfile).
#   5. Builds the llama-helper sidecar and stages it where Tauri expects it.
#   6. Builds the Tauri app and the requested bundles (.deb and/or AppImage).
#      No signing keys or secrets are needed: updater artifacts are disabled
#      for this build via a `tauri build --config` override (tauri.conf.json
#      itself is not modified).
#   7. Prints where the package is and how to install it.
#
# Run with --help for all options. Run with --dry-run to see the commands
# without building anything.
# =============================================================================
set -Eeuo pipefail

# ----------------------------------------------------------------------------
# Constants
# ----------------------------------------------------------------------------
# Same pin as .github/workflows/build-linux.yml: Rust 1.100's cargo moved the
# build-script OUT_DIR one level deeper; tauri-build 2.6.1 and ort-sys
# 2.0.0-rc.10 assume the old depth. Unpin after upgrading to tauri-build >= 2.7
# and ort >= 2.0.0-rc.14. Override with --rust-toolchain=... or
# MEETILY_RUST_TOOLCHAIN=... if you know what you are doing.
DEFAULT_RUST_TOOLCHAIN="1.99.1"
# First Rust minor version known to break the build (see above).
RUST_BROKEN_MINOR=100
# Oldest Rust we would accept as an automatic fallback (edition-2024 crates).
RUST_MIN_FALLBACK_MINOR=85
PNPM_VERSION="9.15.9"     # repo standard (AGENTS.md, workflows)
NODE_MIN_MAJOR=20

# AppImage repack tooling, identical pins/checksums to the upstream workflows.
APPIMAGETOOL_URL="https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage"
APPIMAGETOOL_SHA256="ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0"
APPIMAGE_RUNTIME_URL="https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64"
APPIMAGE_RUNTIME_SHA256="2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d"

# ----------------------------------------------------------------------------
# Paths (works from any directory)
# ----------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
FRONTEND_DIR="$REPO_ROOT/frontend"
TAURI_DIR="$FRONTEND_DIR/src-tauri"
# Absolute, so the script and cargo agree on it after the `cd`s below
TARGET_DIR="$(realpath -m "${CARGO_TARGET_DIR:-$REPO_ROOT/target}")"
if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then export CARGO_TARGET_DIR="$TARGET_DIR"; fi

# ----------------------------------------------------------------------------
# Options
# ----------------------------------------------------------------------------
GPU="auto"
INSTALL_DEPS=0
BUNDLES="deb"
DO_INSTALL=0
PROFILE="release"
DRY_RUN=0
RUST_TOOLCHAIN="${MEETILY_RUST_TOOLCHAIN:-$DEFAULT_RUST_TOOLCHAIN}"
IS_CI=0
if [[ "${CI:-}" == "true" || "${CI:-}" == "1" || -n "${GITHUB_ACTIONS:-}" ]]; then IS_CI=1; fi
PORTABLE="$IS_CI"   # CI artifacts must not be tuned to the runner's CPU

usage() {
  cat <<EOF
Build Meetily from source on Ubuntu/Debian.

Usage: scripts/build-ubuntu.sh [options]

Options:
  --gpu=MODE           auto (default) | cuda | vulkan | cpu
                         auto:   CUDA if an NVIDIA GPU *and* the CUDA toolkit (nvcc)
                                 are present; otherwise Vulkan if its build
                                 prerequisites exist; otherwise CPU.
                         cuda:   NVIDIA only, needs the CUDA toolkit (nvcc).
                         vulkan: any GPU with a Vulkan driver (NVIDIA, AMD, Intel);
                                 needs libvulkan-dev + glslc to build.
                         cpu:    no GPU acceleration.
  --install-deps       Install missing system packages with apt (uses sudo), the
                       pinned Rust toolchain, and rustup itself if missing.
                       Without it the script only checks and tells you what to run.
  --bundles=LIST       deb (default) | appimage | deb,appimage
  --install            After building, install the .deb with 'sudo apt install'.
  --debug              Build the debug profile (faster to compile, slower to run).
  --portable           Do not optimise native code for this machine's CPU
                       (default when CI=true; use it for a build you will copy to
                       a different computer).
  --rust-toolchain=TC  Rust toolchain to use (default $DEFAULT_RUST_TOOLCHAIN, see
                       comment in the script). Also: MEETILY_RUST_TOOLCHAIN=TC.
  --dry-run            Run the checks, print the build commands, build nothing.
  -h, --help           Show this help.

Examples:
  scripts/build-ubuntu.sh --install-deps                 # first build
  scripts/build-ubuntu.sh --gpu=cuda --install           # NVIDIA + CUDA toolkit
  scripts/build-ubuntu.sh --gpu=vulkan --bundles=deb,appimage

The build needs internet access to crates.io, static.rust-lang.org, the npm
registry, github.com (FFmpeg and AppImage tools), cdn.pyke.io (ONNX Runtime)
and fonts.googleapis.com (Next.js font download).
EOF
}

for arg in "$@"; do
  case "$arg" in
    --gpu=*) GPU="${arg#*=}" ;;
    --install-deps) INSTALL_DEPS=1 ;;
    --bundles=*) BUNDLES="${arg#*=}" ;;
    --install) DO_INSTALL=1 ;;
    --debug) PROFILE="debug" ;;
    --portable) PORTABLE=1 ;;
    --rust-toolchain=*) RUST_TOOLCHAIN="${arg#*=}" ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $arg (see --help)" >&2; exit 2 ;;
  esac
done

case "$GPU" in auto|cuda|vulkan|cpu) ;; *) echo "Invalid --gpu=$GPU (auto|cuda|vulkan|cpu)" >&2; exit 2 ;; esac
case "$BUNDLES" in deb|appimage|deb,appimage|appimage,deb) ;; *) echo "Invalid --bundles=$BUNDLES (deb|appimage|deb,appimage)" >&2; exit 2 ;; esac
WANT_DEB=0; WANT_APPIMAGE=0
[[ "$BUNDLES" == *deb* ]] && WANT_DEB=1
[[ "$BUNDLES" == *appimage* ]] && WANT_APPIMAGE=1
if [[ "$DO_INSTALL" == 1 && "$WANT_DEB" == 0 ]]; then
  echo "--install needs a .deb; add deb to --bundles (e.g. --bundles=deb,appimage)." >&2; exit 2
fi

# ----------------------------------------------------------------------------
# Output helpers
# ----------------------------------------------------------------------------
if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  C_RED=$'\033[0;31m'; C_GRN=$'\033[0;32m'; C_YLW=$'\033[1;33m'; C_BLU=$'\033[0;34m'; C_BLD=$'\033[1m'; C_OFF=$'\033[0m'
else
  C_RED=""; C_GRN=""; C_YLW=""; C_BLU=""; C_BLD=""; C_OFF=""
fi
step()  { printf '\n%s==> %s%s\n' "$C_BLU$C_BLD" "$*" "$C_OFF"; }
info()  { printf '    %s\n' "$*"; }
ok()    { printf '    %s%s%s\n' "$C_GRN" "$*" "$C_OFF"; }
warn()  { printf '%sWARNING:%s %s\n' "$C_YLW$C_BLD" "$C_OFF" "$*" >&2; }
die()   { printf '\n%sERROR:%s %s\n' "$C_RED$C_BLD" "$C_OFF" "$*" >&2; exit 1; }
have()  { command -v "$1" >/dev/null 2>&1; }

CURRENT_STEP="startup"
on_error() {
  local code=$?
  printf '\n%sERROR:%s step "%s" failed (exit code %s).\n' "$C_RED$C_BLD" "$C_OFF" "$CURRENT_STEP" "$code" >&2
  printf 'Scroll up for the first error message. Re-run with the same options after fixing it;\n' >&2
  printf 'finished parts of the build are cached and will not be rebuilt.\n' >&2
  exit "$code"
}
trap on_error ERR

# Print a command (shell-quoted) and run it, unless --dry-run.
run() {
  printf '    %s+%s' "$C_BLD" "$C_OFF"
  printf ' %q' "$@"
  printf '\n'
  if [[ "$DRY_RUN" == 0 ]]; then "$@"; fi
}

# Export an environment variable for the build and show it.
setenv() {
  export "$1=$2"
  printf '    %sexport%s %s=%q\n' "$C_BLD" "$C_OFF" "$1" "$2"
}

SUDO=()
if [[ "$(id -u)" -ne 0 ]]; then
  if have sudo; then SUDO=(sudo); else SUDO=(__no_sudo__); fi
fi
as_root() {
  if [[ "${SUDO[0]:-}" == "__no_sudo__" ]]; then die "This step needs root but 'sudo' is not installed. Re-run as root."; fi
  run "${SUDO[@]}" "$@"
}

ver_ge() { [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" == "$2" ]]; }  # $1 >= $2

# ----------------------------------------------------------------------------
# 0. Platform
# ----------------------------------------------------------------------------
CURRENT_STEP="platform check"
step "Checking platform"
[[ -f "$TAURI_DIR/tauri.conf.json" ]] || die "Cannot find $TAURI_DIR/tauri.conf.json - is this script inside the Meetily repo?"
[[ "$(uname -s)" == "Linux" ]] || die "This script is for Linux. See docs/BUILDING.md for other platforms."
[[ "$(uname -m)" == "x86_64" ]] || warn "Only x86_64 is tested; continuing on $(uname -m)."

OS_ID="unknown"; OS_LIKE=""; OS_PRETTY="unknown"
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_ID="${ID:-unknown}"; OS_LIKE="${ID_LIKE:-}"; OS_PRETTY="${PRETTY_NAME:-$OS_ID}"
fi
IS_DEBIAN_LIKE=0
if [[ "$OS_ID" == "ubuntu" || "$OS_ID" == "debian" || "$OS_LIKE" == *debian* || "$OS_LIKE" == *ubuntu* ]] && have dpkg-query && have apt-get; then
  IS_DEBIAN_LIKE=1
fi
info "System:  $OS_PRETTY ($(uname -m))"
info "Repo:    $REPO_ROOT"
info "Options: gpu=$GPU bundles=$BUNDLES profile=$PROFILE portable=$PORTABLE install-deps=$INSTALL_DEPS dry-run=$DRY_RUN"
if [[ "$IS_DEBIAN_LIKE" == 0 ]]; then
  warn "This does not look like Ubuntu/Debian. Package checks are skipped; install the equivalents of"
  warn "webkit2gtk-4.1, gtk3, librsvg, appindicator, alsa, libpulse, openssl, clang/libclang, cmake, patchelf yourself."
fi

# Free disk space (a release build with GPU backends needs ~15-25 GB).
# Measure on the nearest existing directory (nothing is created here; --dry-run writes nothing).
df_dir="$TARGET_DIR"
while [[ ! -d "$df_dir" && "$df_dir" != "/" ]]; do df_dir="$(dirname "$df_dir")"; done
free_kb="$(df -Pk "$df_dir" 2>/dev/null | awk 'NR==2{print $4}')" || free_kb=""
if [[ -n "$free_kb" && "$free_kb" -lt $((15 * 1024 * 1024)) ]]; then
  warn "Only $((free_kb / 1024 / 1024)) GB free under $TARGET_DIR; the build may need 15-25 GB."
fi

# ----------------------------------------------------------------------------
# Package helpers (Debian/Ubuntu)
# ----------------------------------------------------------------------------
pkg_installed() { [[ "$(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null || true)" == "installed" ]]; }
pkg_available() {
  local cand
  cand="$(apt-cache policy "$1" 2>/dev/null | awk '/Candidate:/{print $2; exit}')"
  [[ -n "$cand" && "$cand" != "(none)" ]]
}
# Resolve "a|b|c" to an installed alternative ("" if none installed).
alt_installed() {
  local p; local IFS='|'
  for p in $1; do if pkg_installed "$p"; then echo "$p"; return 0; fi; done
  return 1
}
# Resolve "a|b|c" to the first alternative apt can install (falls back to the first name).
alt_installable() {
  local p first=""; local IFS='|'
  for p in $1; do
    [[ -z "$first" ]] && first="$p"
    if pkg_available "$p"; then echo "$p"; return 0; fi
  done
  echo "$first"
}

APT_UPDATED=0
apt_install() {
  [[ "$#" -gt 0 ]] || return 0
  if [[ "$APT_UPDATED" == 0 ]]; then
    as_root env DEBIAN_FRONTEND=noninteractive apt-get update
    APT_UPDATED=1
  fi
  as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"
}

# Returns missing packages (installable names) for a list of specs, one per line.
missing_packages() {
  local spec
  for spec in "$@"; do
    if ! alt_installed "$spec" >/dev/null; then alt_installable "$spec"; fi
  done
}

# ----------------------------------------------------------------------------
# 1. GPU backend selection
# ----------------------------------------------------------------------------
CURRENT_STEP="GPU selection"
step "Selecting acceleration backend (--gpu=$GPU)"

# Vulkan build prerequisites for whisper.cpp and llama.cpp (ggml-vulkan):
# CMake's find_package(Vulkan COMPONENTS glslc) needs the Vulkan headers +
# loader (libvulkan-dev ships vulkan.h, vulkan.hpp, libvulkan.so, vulkan.pc on
# Ubuntu 24.04) and the glslc shader compiler (package glslc). On Linux neither
# whisper-rs-sys nor llama-cpp-sys-2 needs VULKAN_SDK (that is Windows/macOS
# only), and BLAS_INCLUDE_DIRS is only relevant for the `openblas` feature, so
# the distro packages are sufficient; the LunarG SDK is optional.
VULKAN_PKGS=(libvulkan-dev glslc)
vulkan_build_ready() { have glslc && { pkg-config --exists vulkan 2>/dev/null || [[ -f /usr/include/vulkan/vulkan.h || -n "${VULKAN_SDK:-}" ]]; }; }

NVCC=""
find_nvcc() {
  if have nvcc; then NVCC="$(command -v nvcc)"; return 0; fi
  local c
  for c in "${CUDA_PATH:-}/bin/nvcc" "${CUDA_HOME:-}/bin/nvcc" /usr/local/cuda/bin/nvcc /opt/cuda/bin/nvcc; do
    if [[ -x "$c" ]]; then NVCC="$c"; return 0; fi
  done
  return 1
}
nvidia_gpu_present() { have nvidia-smi && nvidia-smi -L >/dev/null 2>&1; }

cuda_help() {
  cat >&2 <<'EOF'

    How to get the CUDA toolkit (needed only to BUILD with --gpu=cuda):
      * Recommended on Ubuntu 26.04: NVIDIA's own apt repository (CUDA 13.x, supports
        Ubuntu 26.04's GCC 15 and glibc):
          wget https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2604/x86_64/cuda-keyring_1.1-1_all.deb
          sudo dpkg -i cuda-keyring_1.1-1_all.deb && sudo apt update
          sudo apt install cuda-toolkit
          export PATH=/usr/local/cuda/bin:$PATH      # add to ~/.bashrc
        (On Ubuntu 24.04 use .../repos/ubuntu2404/... in the first line.)
      * Ubuntu's own package also works on 24.04 (CUDA 12.0):
          sudo apt install nvidia-cuda-toolkit
        On 26.04 the archive ships CUDA 12.4, which predates glibc 2.41+; NVIDIA's
        forums report header errors (cospi/sinpi "exception specification is
        incompatible") with such combinations, so prefer NVIDIA's repo there.
      * Keep the NVIDIA driver from Ubuntu ("Additional Drivers"); do not install the
        driver from the CUDA repo unless you mean to.
    No toolkit? --gpu=vulkan still runs transcription on your NVIDIA GPU (via the
    Vulkan driver that ships with the NVIDIA driver); it is typically somewhat slower
    than CUDA but needs only: sudo apt install libvulkan-dev glslc
EOF
}

RESOLVED_GPU=""
case "$GPU" in
  cpu) RESOLVED_GPU="cpu" ;;
  vulkan) RESOLVED_GPU="vulkan" ;;
  cuda)
    find_nvcc || { cuda_help; die "--gpu=cuda was requested but the CUDA toolkit (nvcc) was not found."; }
    RESOLVED_GPU="cuda" ;;
  auto)
    if nvidia_gpu_present; then
      gpu_name="$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -n1)" || gpu_name="NVIDIA GPU"
      info "NVIDIA GPU detected: $gpu_name"
      if find_nvcc; then
        RESOLVED_GPU="cuda"
      else
        warn "An NVIDIA GPU is present, but the CUDA toolkit (nvcc) is not installed, so CUDA cannot be built."
        cuda_help
        if vulkan_build_ready || [[ "$INSTALL_DEPS" == 1 && "$IS_DEBIAN_LIKE" == 1 ]]; then
          RESOLVED_GPU="vulkan"
          warn ">>> Falling back to VULKAN (still uses your NVIDIA GPU). Install CUDA and re-run for CUDA. <<<"
        else
          RESOLVED_GPU="cpu"
          warn ">>> Falling back to CPU-ONLY. Install 'libvulkan-dev glslc' (or re-run with --install-deps)"
          warn ">>> for GPU transcription via Vulkan, or install CUDA as shown above. <<<"
        fi
      fi
    elif vulkan_build_ready && have vulkaninfo && vulkaninfo --summary >/dev/null 2>&1; then
      info "No NVIDIA GPU, but Vulkan build tools and a Vulkan driver are present."
      RESOLVED_GPU="vulkan"
    else
      info "No NVIDIA GPU / usable Vulkan setup detected (use --gpu=vulkan to force Vulkan)."
      RESOLVED_GPU="cpu"
    fi ;;
esac
ok "Backend: $RESOLVED_GPU"
if [[ "$RESOLVED_GPU" == "cpu" ]]; then
  info "CPU mode: transcription and local LLM summaries run on the CPU only (slower, but works everywhere)."
fi

# ----------------------------------------------------------------------------
# 2. System packages
# ----------------------------------------------------------------------------
CURRENT_STEP="system packages"
step "Checking system packages"
# Derived from the upstream workflows + docs and from what the locked crates link:
#   webkit2gtk/gtk3/librsvg  -> tauri/wry/tao/muda (webkit2gtk-4.1 pulls in gtk3 dev)
#   appindicator             -> tray icon (tray-icon/libappindicator; the two -dev
#                               packages conflict, either is fine; Tauri recommends ayatana)
#   libssl-dev               -> openssl-sys via reqwest/native-tls
#   libasound2-dev           -> cpal (alsa-sys)
#   libpulse-dev             -> libpulse-binding (Linux system-audio capture)
#   libx11-dev               -> gdkx11-sys
#   clang + libclang-dev     -> bindgen in whisper-rs-sys and llama-cpp-sys-2
#   cmake, build-essential   -> whisper.cpp / llama.cpp
#   patchelf, file           -> Tauri bundler
#   curl                     -> this script / AppImage repack
# Not needed: libxdo-dev (muda is built without libxdo), libxtst/libxrandr (no crate
# links them), libopenblas-dev (only for the unused `openblas` feature).
BASE_PKGS=(build-essential pkg-config curl file cmake clang libclang-dev patchelf
           libwebkit2gtk-4.1-dev librsvg2-dev "libayatana-appindicator3-dev|libappindicator3-dev"
           libssl-dev libasound2-dev libpulse-dev libx11-dev)
EXTRA_PKGS=()
[[ "$RESOLVED_GPU" == "vulkan" ]] && EXTRA_PKGS+=("${VULKAN_PKGS[@]}")
# AppImage bundling/inspection: FUSE 2 library (t64 name on 24.04+).
[[ "$WANT_APPIMAGE" == 1 ]] && EXTRA_PKGS+=("libfuse2t64|libfuse2")
# Node.js is handled below (Ubuntu 24.04's apt nodejs is 18, too old).

if [[ "$IS_DEBIAN_LIKE" == 1 ]]; then
  mapfile -t MISSING < <(missing_packages "${BASE_PKGS[@]}" "${EXTRA_PKGS[@]}")
  if [[ "${#MISSING[@]}" -eq 0 ]]; then
    ok "All required packages are installed."
  elif [[ "$INSTALL_DEPS" == 1 ]]; then
    info "Installing: ${MISSING[*]}"
    apt_install "${MISSING[@]}"
  else
    printf '\n%sMissing packages:%s %s\n' "$C_YLW$C_BLD" "$C_OFF" "${MISSING[*]}" >&2
    printf 'Install them with:\n\n    sudo apt update && sudo apt install %s\n\n' "${MISSING[*]}" >&2
    printf 'or re-run this script with --install-deps.\n' >&2
    if [[ "$DRY_RUN" == 0 ]]; then exit 1; fi
    warn "(--dry-run: continuing anyway)"
  fi
fi

if [[ "$RESOLVED_GPU" == "vulkan" && "$DRY_RUN" == 0 ]]; then
  vulkan_build_ready || die "Vulkan build prerequisites missing (need 'glslc' and the Vulkan headers): sudo apt install libvulkan-dev glslc"
fi

# ----------------------------------------------------------------------------
# 3. CUDA configuration
# ----------------------------------------------------------------------------
if [[ "$RESOLVED_GPU" == "cuda" ]]; then
  CURRENT_STEP="CUDA configuration"
  step "Configuring CUDA"
  find_nvcc || die "nvcc not found."
  nvcc_dir="$(dirname "$NVCC")"
  case ":$PATH:" in *":$nvcc_dir:"*) ;; *) setenv PATH "$nvcc_dir:$PATH" ;; esac
  if [[ -z "${CUDA_PATH:-}" && -d "$nvcc_dir/../lib64" ]]; then setenv CUDA_PATH "$(cd "$nvcc_dir/.." && pwd)"; fi
  nvcc_ver="$("$NVCC" --version | sed -n 's/.*release \([0-9][0-9.]*\).*/\1/p' | head -n1)"
  info "nvcc: $NVCC (CUDA ${nvcc_ver:-unknown})"

  # GPU architecture. The upstream scripts hard-code 75 (Turing). An RTX 4070 Ti
  # is Ada (compute capability 8.9 -> sm_89): a 75-only build still runs there,
  # but only via driver JIT from compute_75 PTX (slow first start, no Ampere/Ada
  # code paths). So: build for the GPU in this machine if nvidia-smi can tell us
  # (e.g. "89"), otherwise for a spread of common architectures. 75 is also the
  # oldest architecture CUDA 13 can still target. Override by exporting
  # CMAKE_CUDA_ARCHITECTURES yourself (whisper-rs-sys/llama-cpp-sys-2 forward
  # every CMAKE_* environment variable to CMake).
  if [[ -z "${CMAKE_CUDA_ARCHITECTURES:-}" ]]; then
    cc_list="$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>/dev/null | tr -d ' .' | sort -u | paste -sd ';' -)" || cc_list=""
    if [[ "$cc_list" =~ ^[0-9]+(\;[0-9]+)*$ ]]; then
      CUDA_ARCHS="$cc_list"
      info "Building CUDA kernels for this machine's GPU(s): sm_${CUDA_ARCHS//;/, sm_}"
    else
      CUDA_ARCHS="75;86;89"
      info "Could not query the GPU; building CUDA kernels for sm_75, sm_86, sm_89 (Turing/Ampere/Ada)."
    fi
    setenv CMAKE_CUDA_ARCHITECTURES "$CUDA_ARCHS"
  fi
  setenv CMAKE_CUDA_STANDARD 17
  setenv CMAKE_POSITION_INDEPENDENT_CODE ON

  # Host compiler compatibility: each nvcc release accepts only GCC up to a
  # certain major version. Ubuntu 26.04 defaults to GCC 15, 24.04 to GCC 13.
  # (Table from NVIDIA's installation guides; 13.x upper bound kept conservative.)
  if [[ -n "$nvcc_ver" && -z "${CUDAHOSTCXX:-}" && -z "${CMAKE_CUDA_HOST_COMPILER:-}" ]] && have g++; then
    max_gcc=15
    if ! ver_ge "$nvcc_ver" 12.4; then max_gcc=12
    elif ! ver_ge "$nvcc_ver" 12.8; then max_gcc=13
    elif ! ver_ge "$nvcc_ver" 13.0; then max_gcc=14
    fi
    gcc_major="$(g++ -dumpversion | cut -d. -f1)"
    if [[ "$gcc_major" -gt "$max_gcc" ]]; then
      host_cxx=""
      for v in $(seq "$max_gcc" -1 9); do
        if have "g++-$v"; then host_cxx="$(command -v "g++-$v")"; break; fi
      done
      if [[ -n "$host_cxx" ]]; then
        warn "CUDA $nvcc_ver supports GCC <= $max_gcc but the default g++ is $gcc_major; using $host_cxx for CUDA code."
        setenv CUDAHOSTCXX "$host_cxx"
        setenv CMAKE_CUDA_HOST_COMPILER "$host_cxx"
      else
        warn "CUDA $nvcc_ver supports GCC <= $max_gcc but the default g++ is $gcc_major and no g++-$max_gcc is installed."
        warn "If the CUDA part of the build fails: sudo apt install g++-$max_gcc   (or install a newer CUDA toolkit)."
      fi
    fi
  fi
  glibc_ver="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')" || glibc_ver=""
  if [[ -n "$nvcc_ver" && -n "$glibc_ver" ]] && ! ver_ge "$nvcc_ver" 12.9 && ver_ge "$glibc_ver" 2.41; then
    warn "CUDA $nvcc_ver with glibc $glibc_ver: older CUDA headers are known to clash with glibc >= 2.41"
    warn "(cospi/sinpi 'exception specification is incompatible'). If the build fails there, install"
    warn "CUDA >= 12.9 / 13.x from NVIDIA's repository (see docs/building_in_linux.md) or use --gpu=vulkan."
  fi
  info "Note: the resulting app links the CUDA runtime/cuBLAS libraries of this toolkit; keep the toolkit"
  info "(or the matching libcudart/libcublas packages) installed on the computer that runs it."
fi

# ----------------------------------------------------------------------------
# 4. Rust toolchain (pinned, without touching your default)
# ----------------------------------------------------------------------------
CURRENT_STEP="Rust toolchain"
step "Checking Rust toolchain"
if [[ -x "$HOME/.cargo/bin/rustup" ]]; then
  case ":$PATH:" in *":$HOME/.cargo/bin:"*) ;; *) export PATH="$HOME/.cargo/bin:$PATH" ;; esac
fi
if ! have rustup; then
  if [[ "$INSTALL_DEPS" == 1 ]]; then
    info "rustup not found; installing it (official installer, no default toolchain change beyond rustup's own)."
    if [[ "$DRY_RUN" == 0 ]]; then
      curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "$RUST_TOOLCHAIN"
      export PATH="$HOME/.cargo/bin:$PATH"
    else
      info "+ curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain $RUST_TOOLCHAIN"
    fi
  else
    if have cargo; then warn "Found cargo at $(command -v cargo) but no rustup; a rustup-managed toolchain is required for the pin."; fi
    die "rustup is not installed. Install it with:
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
then open a new terminal (or run: . \"\$HOME/.cargo/env\") and re-run this script. Or re-run with --install-deps."
  fi
fi

rust_minor() { rustup run "$1" rustc -V 2>/dev/null | awk '{print $2}' | cut -d. -f2; }

if [[ "$DRY_RUN" == 1 ]] && ! have rustup; then
  info "(dry-run) would use Rust $RUST_TOOLCHAIN"
elif rustup run "$RUST_TOOLCHAIN" rustc -V >/dev/null 2>&1; then
  ok "Using Rust $(rustup run "$RUST_TOOLCHAIN" rustc -V | awk '{print $2}') (toolchain '$RUST_TOOLCHAIN')"
else
  installed_ok=0
  if [[ "$INSTALL_DEPS" == 1 || "$IS_CI" == 1 ]]; then
    info "Installing Rust toolchain $RUST_TOOLCHAIN (your default toolchain stays unchanged)."
    if [[ "$DRY_RUN" == 1 ]]; then
      run rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal
      installed_ok=1
    elif run rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal; then
      installed_ok=1
    fi
  fi
  if [[ "$installed_ok" == 0 ]]; then
    # Fall back to an already-installed toolchain that is new enough but older
    # than the first known-broken release.
    best=""; best_minor=0
    while read -r tc _; do
      [[ -n "$tc" ]] || continue
      m="$(rust_minor "$tc")" || m=""
      [[ "$m" =~ ^[0-9]+$ ]] || continue
      if [[ "$m" -ge "$RUST_MIN_FALLBACK_MINOR" && "$m" -lt "$RUST_BROKEN_MINOR" && "$m" -gt "$best_minor" ]]; then best="$tc"; best_minor="$m"; fi
    done < <(rustup toolchain list 2>/dev/null)
    if [[ -n "$best" ]]; then
      warn "Rust $RUST_TOOLCHAIN is not installed$( [[ "$INSTALL_DEPS" == 1 ]] && echo " and could not be downloaded" )."
      warn "Using installed toolchain '$best' (1.$best_minor), which predates the Rust 1.100 breakage."
      RUST_TOOLCHAIN="$best"
    else
      die "Rust toolchain $RUST_TOOLCHAIN is not installed. Install it (your default stays unchanged) with:
    rustup toolchain install $RUST_TOOLCHAIN --profile minimal
or re-run this script with --install-deps."
    fi
  fi
fi
# Make every cargo/rustc invocation below (including the ones Tauri's CLI makes)
# use this toolchain, without `rustup default`.
setenv RUSTUP_TOOLCHAIN "$RUST_TOOLCHAIN"
if [[ "$DRY_RUN" == 0 ]]; then
  HOST_TRIPLE="$(rustc -vV | awk '/^host:/{print $2}')"
  minor="$(rustc -V | awk '{print $2}' | cut -d. -f2)"
  if [[ "$minor" =~ ^[0-9]+$ && "$minor" -ge "$RUST_BROKEN_MINOR" ]]; then
    warn "rustc $(rustc -V | awk '{print $2}') is >= 1.$RUST_BROKEN_MINOR, which is known to break tauri-build 2.6.1 / ort-sys rc.10."
  fi
else
  HOST_TRIPLE="$(rustc -vV 2>/dev/null | awk '/^host:/{print $2}')" || HOST_TRIPLE=""
  HOST_TRIPLE="${HOST_TRIPLE:-x86_64-unknown-linux-gnu}"
fi
info "Host target: $HOST_TRIPLE"

# ----------------------------------------------------------------------------
# 5. Node.js + pnpm
# ----------------------------------------------------------------------------
CURRENT_STEP="Node.js / pnpm"
step "Checking Node.js and pnpm"
node_help() {
  cat >&2 <<EOF
    Node.js >= $NODE_MIN_MAJOR is required. Options:
      * Ubuntu 26.04: sudo apt install nodejs npm   (check: node --version)
      * Any Ubuntu:   NodeSource packages, https://github.com/nodesource/distributions
                      e.g. curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install nodejs
      * Per-user:     nvm, https://github.com/nvm-sh/nvm  ->  nvm install 22
EOF
}
node_major=0
if have node; then node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"; fi
if [[ "$node_major" -lt "$NODE_MIN_MAJOR" ]]; then
  if [[ "$INSTALL_DEPS" == 1 && "$IS_DEBIAN_LIKE" == 1 ]]; then
    cand="$(apt-cache policy nodejs 2>/dev/null | awk '/Candidate:/{print $2; exit}')"
    cand_major="$(echo "$cand" | sed -E 's/^[0-9]+://; s/^([0-9]+).*/\1/')"
    if [[ "$cand_major" =~ ^[0-9]+$ && "$cand_major" -ge "$NODE_MIN_MAJOR" ]]; then
      apt_install nodejs npm
      node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    fi
  fi
  if [[ "$node_major" -lt "$NODE_MIN_MAJOR" ]]; then
    node_help
    if [[ "$DRY_RUN" == 0 ]]; then
      die "Node.js >= $NODE_MIN_MAJOR not found (found: $(node --version 2>/dev/null || echo none))."
    fi
    warn "(--dry-run: continuing anyway)"
  fi
fi
[[ "$node_major" -ge "$NODE_MIN_MAJOR" ]] && ok "Node.js $(node --version)"

# pnpm: the repo standard is $PNPM_VERSION (pnpm 10 changes dependency
# build-script handling). Tauri's beforeBuildCommand calls plain `pnpm`, so we
# put a shim for the right version first on PATH for the duration of the build.
SHIM_DIR=""
cleanup() { if [[ -n "$SHIM_DIR" && -d "$SHIM_DIR" ]]; then rm -rf "$SHIM_DIR"; fi; }
trap cleanup EXIT
pnpm_cmd=()
if have pnpm && [[ "$(pnpm --version 2>/dev/null)" == "$PNPM_VERSION" ]]; then
  pnpm_cmd=(pnpm)
elif have corepack; then
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  pnpm_cmd=(corepack "pnpm@$PNPM_VERSION")
elif have npx; then
  pnpm_cmd=(npx --yes "pnpm@$PNPM_VERSION")
fi
if [[ "${#pnpm_cmd[@]}" -eq 0 ]]; then
  if [[ "$DRY_RUN" == 0 ]]; then
    die "pnpm $PNPM_VERSION is needed and neither corepack nor npx is available. Install it with:
    sudo npm install -g pnpm@$PNPM_VERSION
  or: curl -fsSL https://get.pnpm.io/install.sh | env PNPM_VERSION=$PNPM_VERSION sh -"
  fi
  pnpm_cmd=(pnpm)
fi
if [[ "${pnpm_cmd[0]}" != "pnpm" ]]; then
  if have pnpm; then info "Found pnpm $(pnpm --version 2>/dev/null), but this repo uses $PNPM_VERSION; using: ${pnpm_cmd[*]}"; fi
  SHIM_DIR="$(mktemp -d "${TMPDIR:-/tmp}/meetily-pnpm.XXXXXX")"
  printf '#!/bin/sh\nexec %s "$@"\n' "$(printf '%q ' "${pnpm_cmd[@]}")" > "$SHIM_DIR/pnpm"
  chmod +x "$SHIM_DIR/pnpm"
  export PATH="$SHIM_DIR:$PATH"
fi
if [[ "$DRY_RUN" == 0 ]]; then
  got="$(pnpm --version 2>/dev/null || true)"
  [[ "$got" == "$PNPM_VERSION" ]] || die "Could not run pnpm $PNPM_VERSION (got '${got:-nothing}'). Try: sudo npm install -g pnpm@$PNPM_VERSION"
  ok "pnpm $got"
else
  info "pnpm via: ${pnpm_cmd[*]}"
fi

# ----------------------------------------------------------------------------
# 6. Build environment
# ----------------------------------------------------------------------------
CURRENT_STEP="build environment"
step "Preparing build environment"
setenv CARGO_TERM_COLOR "${CARGO_TERM_COLOR:-auto}"
# whisper-rs-sys 0.11.1 generates its FFI bindings with bindgen 0.69, which
# emits empty (opaque) structs with clang 21 (Ubuntu 26.04) and then whisper-rs
# fails with "no field ... on type whisper_full_params". Use the bindings that
# ship inside the crate instead; they were compared against bindings generated
# with clang 18 and declare the same whisper/ggml types and functions.
setenv WHISPER_DONT_GENERATE_BINDINGS 1
# llama.cpp's bundled cpp-httplib does not compile against OpenSSL 4 (const
# X509_NAME); the helper never uses HTTPS, so build it without OpenSSL (same as
# the upstream workflows).
HELPER_ENV=(CMAKE_DISABLE_FIND_PACKAGE_OpenSSL=TRUE)
# NOTE: WHISPER_NO_AVX/WHISPER_NO_AVX2 from the upstream Linux workflow are
# deliberately NOT set: a local build should use the CPU it runs on.
# Tauri config override, merged over tauri.conf.json for this build only:
#  * bundle.createUpdaterArtifacts=false: tauri.conf.json enables updater
#    artifacts and ships an updater pubkey, so `tauri build` would otherwise
#    fail without TAURI_SIGNING_PRIVATE_KEY (which only upstream has).
#  * (portable builds) the same pre-bundle CPU-portability check as upstream
#    build.yml.
VERIFY_SCRIPT=""
if [[ "$PORTABLE" == 1 ]]; then
  info "Portable build: no host-CPU specialisation (same as upstream release builds; keeps AVX2, no AVX-512)."
  setenv CMAKE_PROJECT_INCLUDE "$REPO_ROOT/.github/force-portable-ggml.cmake"
  setenv RUSTFLAGS "${RUSTFLAGS:+$RUSTFLAGS }-C target-cpu=x86-64-v2"
  VERIFY_SCRIPT="node .github/verify-portable-ggml.cjs $TARGET_DIR/$PROFILE"
  # The helper is always built in release; only then can its cache be checked.
  [[ "$PROFILE" == "release" ]] && VERIFY_SCRIPT+=" --require-llama"
fi
TAURI_CONFIG_OVERRIDE="$(node -e '
  const [verify, cwd] = process.argv.slice(1);
  const cfg = { bundle: { createUpdaterArtifacts: false } };
  if (verify) cfg.build = { beforeBundleCommand: { script: verify, cwd } };
  process.stdout.write(JSON.stringify(cfg));
' "$VERIFY_SCRIPT" "$REPO_ROOT" 2>/dev/null)" || TAURI_CONFIG_OVERRIDE='{"bundle":{"createUpdaterArtifacts":false}}'
info "Tauri config override: $TAURI_CONFIG_OVERRIDE"
FEATURE_ARGS=()
HELPER_FEATURE_ARGS=()
case "$RESOLVED_GPU" in
  # whisper-rs (app) and llama-cpp-2 (helper) both expose `cuda` and `vulkan`.
  cuda)   FEATURE_ARGS=(--features cuda);   HELPER_FEATURE_ARGS=(--features cuda) ;;
  vulkan) FEATURE_ARGS=(--features vulkan); HELPER_FEATURE_ARGS=(--features vulkan) ;;
  cpu)    ;;
esac
BUNDLE_ARGS=(--bundles "$BUNDLES")
PROFILE_ARGS=()
[[ "$PROFILE" == "debug" ]] && PROFILE_ARGS=(--debug)
if [[ "$WANT_APPIMAGE" == 1 ]]; then
  # Stripping breaks the AppImage bundling step (same as frontend/build-gpu.sh).
  setenv NO_STRIP true
  setenv APPIMAGE_EXTRACT_AND_RUN 1
fi
if [[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then info "TAURI_SIGNING_PRIVATE_KEY is set but not needed (updater artifacts are disabled)."; fi

# ----------------------------------------------------------------------------
# 7. Frontend dependencies
# ----------------------------------------------------------------------------
CURRENT_STEP="frontend dependencies (pnpm install)"
step "Installing frontend dependencies"
cd "$FRONTEND_DIR"
# confirmModulesPurge=false: if node_modules was created by a different pnpm
# version, pnpm asks "remove and reinstall from scratch?" and would hang here
# without a terminal. node_modules is fully regenerated, so answer yes up front.
info "Note: frontend/node_modules may be removed and recreated if it was installed by a different pnpm version."
run pnpm install --frozen-lockfile --config.confirmModulesPurge=false

# ----------------------------------------------------------------------------
# 8. llama-helper sidecar
# ----------------------------------------------------------------------------
CURRENT_STEP="llama-helper sidecar build"
step "Building llama-helper sidecar (${RESOLVED_GPU})"
cd "$REPO_ROOT"
run env "${HELPER_ENV[@]}" cargo build --release -p llama-helper "${HELPER_FEATURE_ARGS[@]}"
run mkdir -p "$TAURI_DIR/binaries"
run find "$TAURI_DIR/binaries" -maxdepth 1 -name 'llama-helper*' -delete
run cp "$TARGET_DIR/release/llama-helper" "$TAURI_DIR/binaries/llama-helper-$HOST_TRIPLE"
# FFmpeg (the other externalBin) is downloaded by src-tauri/build.rs during the app build.

# ----------------------------------------------------------------------------
# 9. Tauri app + bundles
# ----------------------------------------------------------------------------
CURRENT_STEP="Tauri app build"
step "Building Meetily ($PROFILE, $RESOLVED_GPU, bundles: $BUNDLES) - this takes a while"
STAMP="$(mktemp "${TMPDIR:-/tmp}/meetily-build-stamp.XXXXXX")"
trap 'cleanup; rm -f "$STAMP"' EXIT
CONFIG_ARGS=(--config "$TAURI_CONFIG_OVERRIDE")
CI_ARGS=()
[[ "$IS_CI" == 1 ]] && CI_ARGS=(--ci)
cd "$FRONTEND_DIR"
run pnpm exec tauri build "${PROFILE_ARGS[@]}" "${BUNDLE_ARGS[@]}" "${FEATURE_ARGS[@]}" "${CONFIG_ARGS[@]}" "${CI_ARGS[@]}"

# ----------------------------------------------------------------------------
# 10. AppImage post-processing (same as upstream workflows)
# ----------------------------------------------------------------------------
BUNDLE_DIR="$TARGET_DIR/$PROFILE/bundle"
postprocess_appimage() {
  # Removes the bundled libwayland-client (clashes with the host's Wayland
  # compositor libraries) and repacks with the static type2 runtime so the
  # AppImage does not need libfuse2 on the host. Best effort: on any failure
  # the original AppImage is kept.
  local img="$1" work
  work="$(mktemp -d "${TMPDIR:-/tmp}/meetily-appimage.XXXXXX")"
  if (
    set -e
    cd "$work"
    curl -fsSL --retry 3 -o appimagetool "$APPIMAGETOOL_URL"
    curl -fsSL --retry 3 -o runtime "$APPIMAGE_RUNTIME_URL"
    printf '%s  appimagetool\n%s  runtime\n' "$APPIMAGETOOL_SHA256" "$APPIMAGE_RUNTIME_SHA256" | sha256sum -c - >/dev/null
    chmod +x appimagetool "$img"
    "$img" --appimage-extract >/dev/null
    find squashfs-root -name 'libwayland-client.so*' -type f -delete
    ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 ./appimagetool --no-appstream --runtime-file runtime squashfs-root repacked.AppImage >/dev/null
    mv -f repacked.AppImage "$img"
    chmod +x "$img"
  ); then
    ok "AppImage repacked (libwayland-client removed, static runtime)."
  else
    warn "AppImage post-processing failed (download blocked?); keeping the original AppImage. It may need: sudo apt install libfuse2t64"
  fi
  rm -rf "$work"
}

if [[ "$DRY_RUN" == 1 ]]; then
  step "Dry run finished - nothing was built."
  info "Artifacts would appear under: $BUNDLE_DIR/{deb,appimage}/"
  exit 0
fi

CURRENT_STEP="collecting artifacts"
mapfile -t DEBS < <(find "$BUNDLE_DIR/deb" -maxdepth 1 -name '*.deb' -newer "$STAMP" 2>/dev/null | sort)
mapfile -t APPIMAGES < <(find "$BUNDLE_DIR/appimage" -maxdepth 1 -name '*.AppImage' -newer "$STAMP" 2>/dev/null | sort)
if [[ "$WANT_APPIMAGE" == 1 && "${#APPIMAGES[@]}" -gt 0 ]]; then
  step "Post-processing AppImage"
  for img in "${APPIMAGES[@]}"; do postprocess_appimage "$img"; done
fi
[[ "$WANT_DEB" == 0 || "${#DEBS[@]}" -gt 0 ]] || die "Build finished but no new .deb was found under $BUNDLE_DIR/deb."
[[ "$WANT_APPIMAGE" == 0 || "${#APPIMAGES[@]}" -gt 0 ]] || die "Build finished but no new AppImage was found under $BUNDLE_DIR/appimage."

# ----------------------------------------------------------------------------
# 11. Install / summary
# ----------------------------------------------------------------------------
if [[ "$DO_INSTALL" == 1 ]]; then
  CURRENT_STEP="installing the .deb"
  step "Installing ${DEBS[0]##*/}"
  as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y "${DEBS[0]}"
fi

step "Done: Meetily built with backend '$RESOLVED_GPU' ($PROFILE)"
for f in "${DEBS[@]}"; do
  printf '    %s.deb:%s      %s\n' "$C_BLD" "$C_OFF" "$f"
done
for f in "${APPIMAGES[@]}"; do
  printf '    %sAppImage:%s  %s\n' "$C_BLD" "$C_OFF" "$f"
done
echo
if [[ "${#DEBS[@]}" -gt 0 ]]; then
  if [[ "$DO_INSTALL" == 1 ]]; then
    ok "Installed. Start Meetily from your application menu (or run: meetily)."
  else
    echo "Install with:"
    printf '\n    sudo apt install %q\n\n' "${DEBS[0]}"
  fi
fi
if [[ "${#APPIMAGES[@]}" -gt 0 ]]; then
  echo "Or run the AppImage directly:"
  printf '\n    %q\n\n' "${APPIMAGES[0]}"
fi
echo "Note: the in-app updater still points at upstream releases; accepting an in-app update"
echo "replaces this build with the upstream one. Re-run this script to update your build instead."
