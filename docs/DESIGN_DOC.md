# StockRoom Phase 1 — Technical Design Document
**Client:** Kashvi Apparel Retail (Nikhil Jain)  
**Author:** Kuldeep Singh Sisodiya  
**Tech Stack:** PostgreSQL, Prisma ORM, Node.js 22, TypeScript, React 18  

---

## 1. Core Database Tables (One-Line Overview)
* **`companies`:** Stores tenant organizations with unique company identifiers and settings.
* **`sites`:** Represents physical retail stores, warehouses, and tailoring units belonging to a company.
* **`locations`:** Defines sub-zones or racks inside a site (e.g., Main Floor, Backroom, Tailor Station).
* **`staff`:** Stores user accounts and role-based permissions bound to a specific `company_id` and assigned `site_id`.
* **`items`:** Catalogs apparel variants (style, colour, size, and fixed size-ratio sets) with item codes unique per company.
* **`movements`:** Append-only immutable ledger recording every stock change, transfer, count, and hold event.

---

## 2. Company-Scoped Schema & Isolation Rules
* **Strict Tenant Scoping:** Every core table (`sites`, `locations`, `staff`, `items`, `movements`) carries a mandatory `company_id` foreign key referencing `companies.id`.
* **Company-Scoped Item Code Uniqueness:** Enforced via composite unique constraint `@@unique([company_id, sku_code])` in Prisma so each company manages its own SKU codes independently.
* **Staff & Site Binding:** Staff roles (`ADMIN`, `MANAGER`, `STAFF`) are linked to their assigned `site_id` and `company_id`. Backend middleware resolves tenant context solely from the authenticated session—never from client request bodies.

### Table Fields (PostgreSQL + Prisma)
1. **`companies`**: `id (PK)`, `name`, `code (UNIQUE)`, `created_at`
2. **`sites`**: `id (PK)`, `company_id (FK)`, `name`, `type (STORE | WAREHOUSE | TAILOR)`, `created_at`
3. **`locations`**: `id (PK)`, `company_id (FK)`, `site_id (FK)`, `name`, `code`, `created_at`
4. **`staff`**: `id (PK)`, `company_id (FK)`, `site_id (FK, nullable)`, `name`, `email (UNIQUE)`, `role`, `created_at`
5. **`items`**: `id (PK)`, `company_id (FK)`, `sku_code`, `style_code`, `colour`, `size`, `is_set (Boolean)`, `set_ratio_json (Nullable)`, `created_at` — *Unique: `(company_id, sku_code)`*
6. **`movements`**: `id (PK)`, `company_id (FK)`, `item_id (FK)`, `from_location_id (FK, nullable)`, `to_location_id (FK, nullable)`, `movement_type`, `quantity_delta`, `reference_code`, `actor_staff_id (FK)`, `created_at`

---

## 3. Immutable Movement Ledger
* **Append-Only Enforcement:** Rows in `movements` are never updated or deleted (`INSERT` only). Corrections or cancellations are recorded as new offsetting reversal entries referencing the original movement.
* **Audit Trail & Stock on Hand:** Every movement records `actor_staff_id`, UTC `created_at`, and `quantity_delta`. Current stock on hand for any item/location is calculated as `SUM(quantity_delta)` across all movements.
* **Customer & Tailor Holds (Handled as Movements):** Placing an item on hold or sending it to a tailor records a `HOLD_PLACED` movement (`-qty` from available floor location into a designated `HOLD` / `TAILOR` location/bucket) so it cannot be sold or transferred until a `HOLD_RELEASED` or `HOLD_COMPLETED` movement is logged.
* **Fixed Size Ratios / Sets:** Set SKUs (`is_set = true`) store their fixed size breakdown in `set_ratio_json` (e.g., `{"S": 1, "M": 2, "L": 2, "XL": 1}`). Sets move as intact units under their set SKU unless explicitly broken via a `SET_UNPACK` ledger transaction.

---

## 4. Mentor Approval
* **Reviewer:** Shaurya Pandey
* **Status:** Submitted for Review
