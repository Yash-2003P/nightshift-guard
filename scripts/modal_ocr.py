#!/usr/bin/env python3
"""Modal deployment for the NightShift OCR engine: `vllm serve` behind `modal.web_server`.

The model weights live on a persistent `HF_HOME` Volume, the container is torn down after
`scaledown_window=300` idle seconds, and the served model is read from the `MODEL_NAME`
environment variable. The exposed endpoint is OpenAI-compatible, so `src/engines.mjs` can call it
with `ENGINE_BACKEND=modal`, `MODAL_OCR_URL=<this url>` and `Authorization: Bearer <key>`.

Deploy:  modal deploy scripts/modal_ocr.py
Env:     MODEL_NAME (default below), HF_TOKEN (optional, for gated weights)
"""

import os

import modal

MODEL_NAME = os.environ.get("MODEL_NAME", "nvidia/Nemotron-3.5-Super-VL-120B-A12B")
HF_TOKEN = os.environ.get("HF_TOKEN", "")

app = modal.App("nightshift-ocr")

# Persistent Hugging Face cache so weights are downloaded once and reused across cold starts.
hf_volume = modal.Volume.from_name("nightshift-hf-home", create_if_missing=True)

ocr_image = (
    modal.Image.debian_slim()
    .pip_install("vllm")
    .env({"HF_HOME": "/hf-cache", "VLLM_WORKER_MULTIPROC_METHOD": "spawn", "MODEL_NAME": MODEL_NAME})
)

_secrets = [modal.Secret.from_name("nightshift-ocr-secrets")] if HF_TOKEN else []


@app.function(
    image=ocr_image,
    volumes={"/hf-cache": hf_volume},
    gpu="H100",
    timeout=60 * 30,
    scaledown_window=300,
    secrets=_secrets,
)
def run_ocr_server():
    """Start `vllm serve` for the configured model inside the container."""
    import subprocess

    subprocess.run(
        [
            "vllm",
            "serve",
            os.environ.get("MODEL_NAME", MODEL_NAME),
            "--host",
            "0.0.0.0",
            "--port",
            "8000",
            "--dtype",
            "auto",
        ],
        check=True,
    )


# Expose the server as an OpenAI-compatible web endpoint. Modal proxies requests here and tears the
# container down after `scaledown_window` seconds without traffic.
@app.function(
    image=ocr_image,
    volumes={"/hf-cache": hf_volume},
    gpu="H100",
    timeout=60 * 30,
    scaledown_window=300,
    secrets=_secrets,
)
@modal.concurrent(max_inputs=16)
@modal.web_server(port=8000, requires_proxy_auth=True)
def serve():
    run_ocr_server.remote()