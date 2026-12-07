# Opening stock load — 18 Nov 2026 file

**Status:** Proposed for client confirmation  
**Date:** 7 Dec 2026  
**Relates to:** BRD R38, R39, R40 and acceptance check 7

## What was wrong with the file

The old program exported 4,806 rows. The same style is written as `KRT-1042`, `KRT1042` and `krt 1042`. Colour, season and supplier names are repeated under several spellings. About 300 rows have no colour. Some style codes have the size stuck on the end. A few site quantities are negative. The Palda column is sometimes a set count, and the file does not say which rows those are.

## What the load does

Each row is loaded as received, loaded with a stated correction, or left out with a reason. The row report lists all 4,806 lines. Loading the same file again does not create a second item or a second opening movement, so the stock and the report stay the same.

Stock is stored in pieces. Available stock is the sum of movements. The opening movement records the import user and the first receipt date.

A sellable item needs a style, a colour and a size. The item code is unique inside Kashvi.

## Corrections the team will apply

- Style codes are stored as prefix, hyphen, number (`KRT-1042`).
- Known colour, size, season and supplier spellings are stored under one name. Wine stays Wine. Baby Pink stays separate from Pink. Bottle Green stays separate from Green.
- `2XL` is stored as `XXL`. `Free`, `F/S` and `Free Size` are stored as `FS`.
- If the size column is empty and the style code ends in a known size, that size is used.
- If the colour column is empty and the description contains exactly one known colour, that colour is used.
- A two-digit receipt year is read as 19xx or 20xx. A blank MRP or a blank date is stored blank and listed as a correction.
- A negative quantity at one site is left out. The other sites on that row are kept.
- Where two sizes of the same style and colour have different MRPs, the first positive MRP in the file is kept. MRP is per style and colour, not per size.
- Age uses the earliest receipt date of that style and colour in the file.

## Rows left out

- The style code cannot be read as a prefix plus a number.
- Colour is still missing after the description check.
- Size is still missing, or the size on the code disagrees with the size column.

## Not decided, so not guessed

- Which Palda quantities are sets (open point 5). They are loaded as pieces until Mr. Sheikh says otherwise. If a row was a set, the piece count at the godown is short.
- Whether sizes 38, 40, 42 and 44 should be merged with letter sizes (open point 6). They stay separate.
- The real names of stores S1 to S5. The file only has the column names.
