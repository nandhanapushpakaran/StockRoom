
# StockRoom – Client Clarification Questions

**Project:** Stock Control System – Release 1.0  
**Client:** Kashvi Apparel Retail, Indore  
**Client Contact:** Mr. Nikhil Jain  
**Module:** Member 1 – User, Authentication and Product Management

---

## 1. User Roles and Permissions

**BRD Reference:** Section 6 – Users; Section 7.1

1. Could you provide the detailed permission matrix for each of the six user roles, specifying which operations they can perform, such as creating, editing, viewing and approving records?

2. The BRD states that users can view stock across all seven locations but can perform actions only at their assigned sites. Are there any exceptions to this rule for specific roles?

---

## 2. Site Management

**BRD Reference:** Section 5.1; Section 7.1

1. Should administrators be allowed to add new stores or godowns beyond the current seven locations?

2. What information should be mandatory when creating a site? For example, site name, site code, address, contact number and site manager.

---

## 3. Product Management

**BRD Reference:** Section 7.2; Section 11

1. Are product categories and fabrics predefined, or should administrators be able to create, edit and deactivate them?

2. Should supplier information be mandatory for every product style?

3. Should the system retain the previous MRP in product history whenever the MRP changes?

---

## 4. Product Sizes and Barcode

**BRD Reference:** Section 7.2; Section 14; Section 15

1. Should numeric sizes (38, 40, 42, 44) and letter sizes (S, M, L, XL) be maintained separately or mapped into a common size structure?

2. Should the new barcode contain only the style code, or should it also include colour and size? Who will be responsible for printing barcode stickers?

---

## 5. Existing Product Data

**BRD Reference:** Section 8; Section 14

1. Can the development team standardize inconsistent style codes, colour names, supplier names and season formats using mapping rules approved by your team?

2. How should rows with missing colour, size, MRP or first receipt date be handled during data import?

3. Should duplicate or inconsistent style codes be consolidated after client verification?

---

## Status

- [x] Client BRD reviewed
- [x] Clarification questions prepared
- [ ] Questions reviewed by team
- [ ] Questions sent to client
- [ ] Client responses received
- [ ] Requirements finalized

---

**Prepared by:** StockRoom Development Team
