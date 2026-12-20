#!/usr/bin/env python3
"""Modal deployment for the optional Patram 1.5 abstention-capable OCR voter.

Patram 1.5 is served behind an OpenAI-compatible ``vllm serve`` endpoint. The model weights live on a
persistent Hugging Face Volume, and the container is torn down after ``scaledown_window`` idle seconds.
Set ``PATRAM_MODEL`` to override the default checkpoint and ``HF_TOKEN`` when the weights are gated.

Deploy:  modal deploy scripts/modal_patram.py
Env:     PATRAM_MODEL (default below), HF_TOKEN (optional, for gated weights)
"""

import os

import modal

MODEL_NAME = os.environ.get("PATRAM_MODEL", "bharatgenai/Patram1.5-7B")
HF_TOKEN = os.environ.get("HF_TOKEN", "")

app = modal.App("nightshift-patram")

# Persistent Hugging Face cache so weights are downloaded once and reused across cold starts.
hf_volume = modal.Volume.from_name("nightshift-patram-hf-home", create_if_missing=True)

patram_image = (
    modal.Image.debian_slim()
    .pip_install("vllm")
    .env({"HF_HOME": "/hf-cache", "VLLM_WORKER_MULTIPROC_METHOD": "spawn", "MODEL_NAME": MODEL_NAME})
)

_secrets = [modal.Secret.from_name("nightshift-patram-secrets")] if HF_TOKEN else []


@app.function(
    image=patram_image,
    volumes={"/hf-cache": hf_volume},
    gpu="H100",
    timeout=60 * 30,
    scaledown_window=300,
    secrets=_secrets,
)
def run_patram_server():
    """Start `vllm serve` for the configured Patram checkpoint inside the container."""
    import subprocess

    subprocess.run(
        [
            "vllm",
            "serve",
            os.environ.get("PATRAM_MODEL", MODEL_NAME),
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
    image=patram_image,
    volumes={"/hf-cache": hf_volume},
    gpu="H100",
    timeout=60 * 30,
    scaledown_window=300,
    secrets=_secrets,
)
@modal.concurrent(max_inputs=16)
@modal.web_server(port=8000, requires_proxy_auth=True)
def serve():
    run_patram_server.remote()
