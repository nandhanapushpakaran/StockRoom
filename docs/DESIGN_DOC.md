# StockRoom Phase 1 & 2 — Technical Design Document
**Client:** Kashvi Apparel Retail (Nikhil Jain)  
**Author:** Kuldeep Singh Sisodiya  
**Tech Stack:** PostgreSQL, Prisma ORM, Node.js 22, TypeScript, React 18  

---

## 1. Core Database Tables (One-Line Overview)
- **`companies`:** Stores tenant organizations with unique company identifiers and settings.
- **`sites`:** Represents physical retail stores and warehouses belonging to a company.
- **`locations`:** Defines sub-zones or racks inside a site (e.g., Main Floor, Backroom).
- **`staff`:** Stores user accounts and role-based permissions bound to a specific `company_id` and assigned `site_id`.
- **`items`:** Catalogs apparel variants (style, colour, size, and fixed size-ratio sets) with item codes unique per company.
- **`movements`:** Append-only immutable ledger recording every stock change, transfer, count, and hold event.

---

## 2. Company-Scoped Schema & Isolation Rules
- **Strict Tenant Scoping:** Every core table (`sites`, `locations`, `staff`, `items`, `movements`) carries a mandatory `company_id` foreign key referencing `companies.id`.
- **Company-Scoped Item Code Uniqueness:** Enforced via composite unique constraint `@@unique([company_id, sku_code])` in Prisma so each company manages its own SKU codes independently.
- **Staff & Site Binding:** Staff roles (`ADMIN`, `MANAGER`, `STAFF`) are linked to their assigned `site_id` and `company_id`. Backend middleware resolves tenant context solely from the authenticated session—never from client request bodies.

### Table Fields (PostgreSQL + Prisma)
1. **`companies`**: `id (PK)`, `name`, `code (UNIQUE)`, `created_at`
2. **`sites`**: `id (PK)`, `company_id (FK)`, `name`, `type (STORE | WAREHOUSE)`, `created_at`
3. **`locations`**: `id (PK)`, `company_id (FK)`, `site_id (FK)`, `name`, `code`, `created_at`
4. **`staff`**: `id (PK)`, `company_id (FK)`, `site_id (FK, nullable)`, `name`, `email (UNIQUE)`, `role`, `created_at`
5. **`items`**: `id (PK)`, `company_id (FK)`, `sku_code`, `style_code`, `colour`, `size`, `is_set (Boolean)`, `set_ratio_json (Nullable)`, `created_at` — *Unique: `(company_id, sku_code)`*
6. **`movements`**: `id (PK)`, `company_id (FK)`, `item_id (FK)`, `from_location_id (FK, nullable)`, `to_location_id (FK, nullable)`, `movement_type`, `quantity_delta`, `reference_code`, `actor_staff_id (FK)`, `created_at`

---

## 3. Immutable Movement Ledger
- **Append-Only Enforcement:** Rows in `movements` are never updated or deleted (`INSERT` only). Corrections or cancellations are recorded as new offsetting reversal entries referencing the original movement.
- **Audit Trail & Stock on Hand:** Every movement records `actor_staff_id`, UTC `created_at`, and `quantity_delta`. Current stock on hand for any item/location is calculated as `SUM(quantity_delta)` across all movements.
- **Customer Holds (Handled as Movements):** Placing an item on hold records a `HOLD_PLACED` movement (`-qty` from available floor location into a designated `HOLD` state) so it cannot be sold or transferred until a `HOLD_RELEASED` or `HOLD_COMPLETED` movement is logged. *(Tailor stock is tracked separately as a piece-level `AT_TAILOR` status; see Section 5 below.)*
- **Fixed Size Ratios / Sets:** Set SKUs (`is_set = true`) store their fixed size breakdown in `set_ratio_json` (e.g., `{"S": 1, "M": 2, "L": 2, "XL": 1}`). Sets move as intact units under their set SKU unless explicitly broken via a `SET_UNPACK` ledger transaction.

---

## 4. Mentor Approval
- **Reviewer:** Shaurya Pandey
- **Status:** Submitted for Review

---

## 5. Phase 2 Design Updates (Kashvi Apparel Retail — Release 2.0)

### 1. Store-to-Store Transfer Dispatch
- **Dispatch Step (Before the Piece Leaves):** The sending store manager records the transfer dispatch in the immutable movement ledger before the piece physically leaves the source store. No godown approval is required. This immediately moves the piece out of the source store's available stock into an in-transit state (tagged with transfer ID, source site, destination site, and timestamp) so it cannot be double-allocated or sold locally.
- **Receipt Step:** When the piece arrives at the destination store, staff confirms receipt, creating a second append-only movement entry that moves it from in-transit into the destination store's active location (existing ledger rows are never edited or deleted).

### 2. Pieces Held at the Tailor
- **Status on the Piece (Not a Location/Site):** Tailor stock is tracked as a status on the piece (`AT_TAILOR`) linked to a tailor identifier/name—not as a separate site or location.
- **Excluded from Available Stock:** Pieces with the `AT_TAILOR` status remain excluded from available-to-allocate stock.
- **Per-Tailor Count:** The inventory screens display a per-tailor count showing how many pieces each tailor currently holds (with a link to the originating movement ledger entry and timestamp).
- **Return Flow:** When the piece returns from the tailor, a new append-only movement entry clears the `AT_TAILOR` status and returns it to available or allocated stock.

### 3. Client Approval Log
- **Client:** Nikhil Jain (Kashvi Apparel Retail)
- **Status:** Pending Written Approval
- **Approval Date:** TBD
