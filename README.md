# Loufie Collection Backend

REST API modular monolith untuk operasional Loufie Collection. Membutuhkan Node.js 22 dan PostgreSQL 17 atau versi kompatibel.

## Setup lokal

```bash
npm install
cp .env.example .env
```

Buat role dan database development. Contoh untuk cluster lokal pada port 5433:

```sql
CREATE ROLE loufie LOGIN PASSWORD 'ganti-password-ini';
CREATE DATABASE loufie_collection OWNER loufie;
```

Sesuaikan `DATABASE_URL` di `.env`, lalu ganti `ADMIN_PASSWORD` dengan password minimal delapan karakter. Jangan gunakan nilai placeholder.

```bash
npm run db:migrate
npm run db:seed-admin
npm run dev
```

API tersedia di `http://127.0.0.1:8000/api`. Pemeriksaan koneksi database tersedia di `GET /api/health`.

## Perintah

```bash
npm run typecheck
npm test
npm run build
npm start
```

`npm start` menjalankan hasil `npm run build`. Untuk development gunakan `npm run dev`.

## Aturan data penting

- Seluruh mutasi stok dijalankan di backend dan dicatat di `stock_movements`.
- Saldo upah/kasbon berasal dari ledger penjahit; upah menutup utang tertua lebih dahulu.
- Transaksi posted tidak diedit atau dihapus. Koreksi membuat dokumen `REVERSAL` dengan alasan.
- Migration SQL adalah sumber kebenaran skema dan dijalankan berurutan dari `src/db/migrations/`.
- Seed Admin aman dijalankan sekali; script menolak placeholder dan username duplikat.

## Environment

- `HOST`, `PORT`: alamat backend lokal.
- `DATABASE_URL`: koneksi PostgreSQL.
- `FRONTEND_ORIGIN`: origin frontend yang diizinkan memakai cookie sesi.
- `SESSION_TTL_HOURS`: masa aktif sesi.
- `ADMIN_USERNAME`, `ADMIN_PASSWORD`: hanya dipakai script seed.

Jangan commit `.env` atau data pribadi nyata.
