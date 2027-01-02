# Third-party notices

PokoPop v0.1.0 is a source distribution. Dependency code and optional speech models retain their own licenses. The public character artwork shipped under `apps/mobile-web/public/theme/` is governed by its separate CC BY-NC-SA 4.0 notice below. No speech model weights or signed apps are included. See [pnpm-lock.yaml](pnpm-lock.yaml) and [Package.resolved](apps/ios/ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved) for the resolved dependencies.

## Public artwork

The artwork in `apps/mobile-web/public/theme/` consists of PokoPop chibi sprites, motion frames, three day/night living-room backgrounds and prop images. It is a derivative community work based on the references credited in [LICENSE-ASSETS.md](apps/mobile-web/public/theme/LICENSE-ASSETS.md), and is licensed under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). Attribution is required, commercial use is excluded, and adaptations must use the same license. The project is unofficial and has no affiliation with the companies or marks named in that notice.

## iOS speech

- **@capgo/capacitor-speech-recognition@9.0.1** by Martin Donadieu / Capgo, [MPL-2.0](https://www.mozilla.org/MPL/2.0/). [Corresponding upstream source, tag 9.0.1](https://github.com/Cap-go/capacitor-speech-recognition/tree/9.0.1). PokoPop references the unmodified plugin via pnpm and Swift Package Manager. When distributing an executable that contains the plugin, retain notices and tell recipients how to obtain the corresponding MPL-covered source, including your changes to covered files, under MPL-2.0.
- **WhisperKit 1.2.0**, Copyright (c) 2024 argmax, inc. [MIT license and source](https://github.com/argmaxinc/WhisperKit/blob/a2e6e622cb6d26dda8df9f3182bd72575432e655/LICENSE). Preserve its copyright and permission notices when redistributing. See [upstream NOTICES](https://github.com/argmaxinc/WhisperKit/blob/a2e6e622cb6d26dda8df9f3182bd72575432e655/NOTICES) for Apache-2.0 components derived from Hugging Face swift-transformers.
- Optional [Core ML conversions of OpenAI Whisper](https://huggingface.co/argmaxinc/whisperkit-coreml) download separately on the device. Check the model repository and [Whisper license](https://github.com/openai/whisper/blob/main/LICENSE) before redistribution. The Mac file checks below apply only to SenseVoiceSmall.

## Optional macOS speech

**SenseVoiceSmall by FunAudioLLM / FunASR, Alibaba Group.** [Original model](https://huggingface.co/FunAudioLLM/SenseVoiceSmall) · [FunASR Model License v1.1 and SenseVoiceSmall clarification](https://github.com/QwenAudio/SenseVoice/blob/995f3f014d60436dd3f0272b1cad4daa6a46d35c/MODEL_LICENSE.md)

The agreement covers the underlying weights and derivatives including INT8 conversions. Retain the SenseVoiceSmall name and credit the source and authors. Check separate terms for tokens, conversion contributions and other packaged files. The [sherpa-onnx runtime](https://github.com/k2-fsa/sherpa-onnx/blob/master/LICENSE) is Apache-2.0 licensed.

`pnpm setup:mac-asr` obtains the [k2-fsa INT8 conversion dated 2024-07-17](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2) separately from GitHub or a ModelScope mirror. The [installer](scripts/setup-mac-asr.mjs) checks the extracted files and existing copies against these project-pinned SHA-256 fingerprints by default. They identify the tested bytes. They do not authenticate the publisher or cover the archive. Stop on mismatch and verify the source.

| File | SHA-256 |
| --- | --- |
| `model.int8.onnx` | `c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51` |
| `tokens.txt` | `f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc` |

## Other runtime dependencies

The client uses [React and React DOM](https://github.com/facebook/react/blob/main/LICENSE) and [Capacitor and its core plugins](https://github.com/ionic-team/capacitor/blob/main/LICENSE). The protocol and services use [Zod](https://github.com/colinhacks/zod/blob/main/LICENSE), [ws](https://github.com/websockets/ws/blob/master/LICENSE) and [node-qrcode](https://github.com/soldair/node-qrcode/blob/master/LICENSE). Keep the applicable licenses and copyright notices with built distributions. Product names identify compatible applications. Their owners retain their marks.

## Android scanner

The Android APK uses [AndroidX CameraX 1.4.2](https://developer.android.com/jetpack/androidx/releases/camera) and [ZXing Core 3.5.3](https://github.com/zxing/zxing), both Apache-2.0 licensed. ZXing decoding runs locally through CameraX without Google Play Services or ML Kit. Retain the corresponding license notices with redistributed binaries.
