import os
import site
import sys
from pathlib import Path

_REGISTERED_DIRS: set[str] = set()


def configure_cuda_dll_paths() -> list[str]:
    """Register nvidia/*/bin DLL directories on Windows for CTranslate2."""
    if sys.platform != "win32":
        return []

    candidate_roots: list[Path] = [Path(sys.prefix) / "Lib" / "site-packages"]
    try:
        for sp in site.getsitepackages():
            candidate_roots.append(Path(sp))
    except Exception:
        pass

    discovered: list[str] = []
    seen_roots: set[Path] = set()

    for root in candidate_roots:
        resolved_root = root.resolve()
        if resolved_root in seen_roots or not resolved_root.is_dir():
            continue
        seen_roots.add(resolved_root)

        nvidia_dir = resolved_root / "nvidia"
        if not nvidia_dir.is_dir():
            continue

        for bin_dir in sorted(nvidia_dir.glob("*/bin")):
            if not bin_dir.is_dir():
                continue
            bin_str = str(bin_dir.resolve())
            if bin_str in _REGISTERED_DIRS:
                discovered.append(bin_str)
                continue

            if hasattr(os, "add_dll_directory"):
                os.add_dll_directory(bin_str)

            current_path = os.environ.get("PATH", "")
            if bin_str.lower() not in current_path.lower():
                os.environ["PATH"] = f"{bin_str};{current_path}" if current_path else bin_str

            _REGISTERED_DIRS.add(bin_str)
            discovered.append(bin_str)

    return discovered
