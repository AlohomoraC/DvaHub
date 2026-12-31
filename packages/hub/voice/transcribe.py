"""One bounded PTT clip per process. Audio never leaves the host."""
import io
import sys

import av
from opencc import OpenCC
import numpy as np
from faster_whisper import WhisperModel


def decode(data, fmt):
    if fmt == "pcm16":
        return np.frombuffer(data, dtype="<i2")
    # Restrict demuxers to the supported containers, never open playlists.
    formats = {"mp4": "mov", "webm": "matroska", "opus": "ogg", "wav": "wav", "mp3": "mp3"}
    samples = []
    count = 0
    with av.open(io.BytesIO(data), format=formats[fmt]) as source:
        resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
        for frame in source.decode(audio=0):
            frame.pts = None
            for part in resampler.resample(frame):
                count += part.samples
                if count > 16000 * 65:
                    raise ValueError("clip too long")
                samples.append(part.to_ndarray().flatten())
        samples.extend(part.to_ndarray().flatten() for part in resampler.resample(None))
    return np.concatenate(samples)


try:
    audio = decode(sys.stdin.buffer.read(), sys.argv[1])
    if not 0 < audio.size <= 16000 * 65:
        raise ValueError("invalid duration")
except (ValueError, IndexError, av.error.FFmpegError):
    sys.exit(65)

options = dict(device="cpu", compute_type="int8", cpu_threads=2)
try:
    model = WhisperModel(sys.argv[2], local_files_only=True, **options)
except (OSError, RuntimeError, ValueError):
    # Only the first run needs the model registry.
    model = WhisperModel(sys.argv[2], **options)
segments, _ = model.transcribe(audio.astype(np.float32) / 32768, language="zh",
                               vad_filter=True, beam_size=1, condition_on_previous_text=False)
print(OpenCC("t2s").convert("".join(segment.text for segment in segments).strip()))
