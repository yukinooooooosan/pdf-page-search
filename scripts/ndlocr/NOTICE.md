# NDLOCR-Lite and runtime notices

This distribution uses **NDLOCR-Lite 2.0.0**, developed by the National Diet Library, Japan. The bundled OCR and table inference source and trained weights come from the official repository and are distributed with the CC BY 4.0 license and the applicable third-party terms. The source files and models are unmodified. PDF Page Search provides a separate Python adapter for page image input and structured output.

- Source and trained weights https://github.com/ndl-lab/ndlocr-lite/tree/1f3adc7af311af1ce4cbbd4d9089f30781d01313
- CC BY 4.0 https://creativecommons.org/licenses/by/4.0/
- The DEIMv2 layout model uses a DINOv3-distilled backbone. The full **DINOv3 License** is included in `NDLOCR-Lite-dependency-licenses.txt` under “Weights of DEIMv2”. It applies to the relevant model materials. DINOv3 is developed by Meta Platforms. https://github.com/facebookresearch/dinov3/blob/main/LICENSE.md
- The source attribution and applicable PARSeq, DEIMv2 and dependency notices are in the upstream license files. Table structure inference uses the NDL TableCenterNet weights and the implementation from the same official tag.
- The embeddable CPython distribution includes `Python-3.12.10.txt`. The pinned Windows wheels retain their copyright notices, licenses and third-party notices in `ndlocr/runtime/packages`. This includes ONNX Runtime, NumPy, OpenCV, Pillow, PyYAML, lxml, NetworkX, tqdm, flatbuffers, packaging, protobuf and colorama.
- Microsoft Visual C++ runtime DLLs are distributed app-locally from the Visual Studio 2022 x64 redistributables. https://learn.microsoft.com/cpp/windows/redistributing-visual-cpp-files
