#!/usr/bin/env python3
"""
Genera un par de claves asimétricas Ed25519 para AGENTX GALLERY 2.1 Private Preview CDN.
- La clave PRIVADA va ÚNICAMENTE en Railway (`CDN_SIGNING_PRIVATE_KEY`).
- La clave PÚBLICA va ÚNICAMENTE en Cloudflare Worker (`CDN_VERIFY_PUBLIC_KEY`).
Nunca commitear ninguna clave generada en Git.
"""
import base64
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey


def main() -> None:
    private_key = Ed25519PrivateKey.generate()
    private_der = private_key.private_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    public_pem = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode("utf-8")
    public_der = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )

    print("=== RAILWAY SECRET (SOLO BACKEND — NUNCA EN CLOUDFLARE NI FRONTEND) ===")
    print(f"CDN_SIGNING_PRIVATE_KEY={base64.b64encode(private_der).decode('ascii')}")
    print()
    print("=== CLOUDFLARE WORKER SECRET (SOLO CLAVE PÚBLICA DE VERIFICACIÓN) ===")
    print(f"CDN_VERIFY_PUBLIC_KEY={base64.b64encode(public_der).decode('ascii')}")
    print()
    print("=== CLAVE PÚBLICA SPKI PEM (alternativa legible) ===")
    print(public_pem.strip())


if __name__ == "__main__":
    main()
