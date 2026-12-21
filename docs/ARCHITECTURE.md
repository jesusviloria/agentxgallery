# Arquitectura — AGENTX GALLERY 2.0

## Visión general
```mermaid
flowchart LR
  Browser["MacBook / iPhone / Android\n(AGENTX GALLERY & AGENTX STUDIO PWA)"]
  CF["Cloudflare Pages\n(React + TypeScript + Vite + sw.js)"]
  API["FastAPI Backend (:8001)\nAuth, RBAC, Billing, Signed URLs, ZIP"]
  WRK["Python Worker\nPillow + HEIF + CR3 + Async ZIP"]
  SUPA["Supabase\nPostgreSQL + RLS + Auth"]
  B2["Backblaze B2 Privado\n(tenants/{owner_id}/galleries/{id}/...)"]
  PAY["Wompi / Mercado Pago\n(Webhooks verificados COP)"]

  Browser --> CF
  Browser -->|"API + Bearer JWT / Cookie HttpOnly"| API
  Browser -->|"PUT/GET directo (URL firmada)"| B2
  API --> SUPA
  API --> B2
  WRK --> SUPA
  WRK --> B2
  PAY -->|"POST /api/billing/webhooks/{provider}"| API
```

## Componentes clave
1. **Frontend (`frontend/`):** SPA React + TypeScript servida en Cloudflare Pages (local: Vite `:5173` con proxy `/api -> 127.0.0.1:8001`).
2. **Backend (`backend/app/`):** FastAPI async sin acceso directo del cliente a PostgreSQL ni a claves de B2.
3. **StorageService (`backend/app/services/storage.py`):** abstracción S3v4 (`when_required` para compatibilidad con `boto3 >= 1.36` en Backblaze B2) con rutas aisladas por propietario y galería (`tenants/{owner_id}/galleries/{gallery_id}/originals|previews|thumbs|pwa-icons/...`), manteniendo `drive_asset_id` para integración futura con **AGENTX Drive**.
4. **Worker (`backend/app/worker/`):** consume colas PostgreSQL (`claim_next_processing_job`, `claim_next_download_job`) con `FOR UPDATE SKIP LOCKED`, soporta JPEG/PNG/WebP/HEIC/Canon CR3 (extracción embebida + preview manual Lightroom) y empaqueta ZIPs pesados en segundo plano.
5. **PWA dual:**
   - **AGENTX STUDIO:** manifest estático `/studio-manifest.webmanifest` con iconos propios.
   - **Galería de cliente:** manifest dinámico `/api/public/galleries/{token}/manifest.webmanifest` e iconos PNG `180/192/512` derivados de la portada manual + `sw.js` con caché offline aislada por token.
