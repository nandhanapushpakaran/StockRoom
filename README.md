# StockRoom – Stock Control System

A web-based inventory management system developed for **Kashvi Apparel Retail, Indore**.

## Project Overview

StockRoom helps manage inventory across multiple retail stores and a central warehouse. It provides size-wise and colour-wise stock visibility and tracks stock movements.

## Main Features

- User authentication and role-based access
- Product, style, colour and size management
- Purchase receiving and stock entry
- Inter-store and warehouse transfers
- Stock counting and adjustments
- Customer holds and alterations
- Ageing stock reports
- Stock import and reporting

## Technology Stack

- Frontend: React 18 + TypeScript
- Backend: Node.js 22 + TypeScript
- Database: PostgreSQL + Prisma
- Supporting tools: Redis, BullMQ, Socket.io and Docker

## Running Locally

Requirements: Node.js 22, Docker Desktop.

```bash
docker compose up -d          # PostgreSQL and Redis
cd api
cp .env.example .env          # on PowerShell: copy .env.example .env
npm ci
npx prisma db push            # creates the tables
npm test                      # unit tests
npm run dev                   # API on http://localhost:5000
```

On Windows PowerShell, if scripts are blocked, use `npx.cmd` and `npm.cmd`.

## Loading the Client Stock File

The client file `KASHVI_STOCK_DUMP_18NOV.xlsx` is confidential and is not in the repository. Copy it from the Team Workspace to `api/data/`. Without it, the two tests that need it are skipped.

```bash
npm run import:stock          # loads the file and writes the row report
npm run import:stock          # a second run must change nothing
```

The row report is written to `api/data/reports/KASHVI_STOCK_DUMP_18NOV-row-report.csv`, one line per data row, marked `loaded`, `corrected` or `skipped`. For the 18 Nov file the expected result is 4,806 rows: 41 loaded, 4,507 corrected, 258 skipped, 124,715 opening pieces.

To run the load as a background job instead, start the worker with `npm run worker` and call `POST /api/v1/imports/stock-dump`. The response is `202` with a job id.

The correction rules and the open questions with the client are in `docs/decisions/0001-opening-stock-load.md`.

## Team

Developed by a team of four members.

## Project Status

Under development – Release 1.0.
