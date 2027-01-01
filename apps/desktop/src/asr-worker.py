#!/usr/bin/env python3
"""Persistent, line-oriented sherpa-onnx SenseVoice worker."""

import argparse
import array
import json
import os
import re
import sys
import wave


_recognizer = None
_model_path = None
_tokens_path = None


def _load_recognizer(model_path, tokens_path):
    global _recognizer, _model_path, _tokens_path
    if _recognizer is None:
        import sherpa_onnx

        _recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=model_path,
            tokens=tokens_path,
            language="auto",
            use_itn=True,
            num_threads=4,
        )
        _model_path = model_path
        _tokens_path = tokens_path
    elif _model_path != model_path or _tokens_path != tokens_path:
        raise RuntimeError("worker model paths cannot change after initialization")
    return _recognizer


def _read_samples(path):
    with wave.open(path, "rb") as wav:
        if wav.getnchannels() != 1 or wav.getframerate() != 16000 or wav.getsampwidth() != 2:
            raise ValueError("expected 16 kHz mono 16-bit PCM WAV")
        raw = wav.readframes(wav.getnframes())
    samples = array.array("h")
    samples.frombytes(raw)
    if sys.byteorder != "little":
        samples.byteswap()
    if not samples:
        raise ValueError("empty WAV")
    return [sample / 32768.0 for sample in samples]


def _clean_text(text):
    text = re.sub(r"<\|[^|]*\|>", " ", text or "")
    return " ".join(text.split())


def _transcribe(recognizer, wav_path):
    samples = _read_samples(wav_path)
    stream = recognizer.create_stream()
    stream.accept_waveform(16000, samples)
    recognizer.decode_stream(stream)
    return _clean_text(stream.result.text)


def main():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--model", default=os.environ.get("VPAD_ASR_MODEL"))
    parser.add_argument("--tokens", default=os.environ.get("VPAD_ASR_TOKENS"))
    args = parser.parse_args()

    for raw_line in sys.stdin:
        request_id = ""
        try:
            request = json.loads(raw_line)
            request_id = request.get("id", "")
            wav_path = request.get("wavPath")
            model_path = args.model or os.environ.get("VPAD_ASR_MODEL")
            tokens_path = args.tokens or os.environ.get("VPAD_ASR_TOKENS")
            if not isinstance(request_id, str) or not request_id or not isinstance(wav_path, str):
                raise ValueError("invalid request")
            if not model_path or not tokens_path:
                raise ValueError("model files are unavailable")
            recognizer = _load_recognizer(model_path, tokens_path)
            text = _transcribe(recognizer, wav_path)
            response = {"id": request_id, "ok": True, "text": text}
        except Exception:
            # Keep failures generic. In particular, recognized text is never sent to stderr.
            response = {"id": request_id, "ok": False, "error": "ASR worker request failed"}
        try:
            sys.stdout.write(json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\n")
            sys.stdout.flush()
        except Exception:
            break


if __name__ == "__main__":
    main()
