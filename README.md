# Saadiyat - 4D quadrant model

A single web page with four linked quadrants:

1. 3D model (Cesium) with level filter, category filter, colour legend and an info box on click
2. Timeline (Gantt) of the 16 building levels from `NewSCD_TS.xlsx`
3. Concrete volume by month with the cumulative line
4. Level table with start, finish, duration, concrete volume and cumulative volume

## Files

| File | What it is |
| --- | --- |
| `index.html` | Page layout and styling |
| `apps.js` | All the logic, in four marked parts: Core, 3D model, Charts, Start-up |
| `data/schedule.json` | The level schedule (level, duration, start, finish) |
| `data/saadiyat-elements.json` | One row per model element: Revit Element ID, IfcGUID, category, level, volume, concrete basis |

## Put it on GitHub Pages

1. In the `iconmap2cesium` repository create a folder, for example `saadiyat-4d`.
2. Upload `index.html`, `apps.js` and the `data` folder into it (keep the `data` folder name).
3. Open `https://shashank-ippagunta.github.io/iconmap2cesium/saadiyat-4d/`.

The existing viewer at the repository root is not touched. To replace it instead, upload the files to the
repository root.

The page must be opened through a web address (GitHub Pages or a local web server). Opening `index.html` by
double-click will not load the data files.

## Things you can edit

- Schedule dates and durations: `data/schedule.json`.
- Cesium ion token, asset id: `CONFIG` at the top of `apps.js` (EDIT 1).
- Category classes and colours: `STANDARD_CLASSES` in `apps.js` (EDIT 2).

## How the numbers are built

- Schedule: taken from `NewSCD_TS.xlsx` (calendar days, Finish = Start + Duration).
- Level, volume, Revit Element ID and IfcGUID: read from Cesium ion for asset 6246644 (Saadiyat, `2026_SI-P01.rvt`).
- The model has 37 Revit levels and the schedule has 16. Model levels that are not in the schedule are
  grouped under the scheduled level with the nearest elevation.
- 332 elements (mostly roof steel beams) sit more than 4 m above the Revit level they are tagged to. They keep
  their Revit level name in the info box but follow the schedule level of their real position.
- Concrete rule "Extended" (default): the material parameter says concrete, or the family / type name says
  RC / concrete, or the element is on the concrete workset. "Material only" counts only the first test.
- "At level finish" puts the whole level volume in the month the level finishes. "Spread over duration" shares
  it evenly over the level's days.
