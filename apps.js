/* =====================================================================
   SAADIYAT 4-QUADRANT MODEL  -  apps.js
   Part 1 of 4: CORE  (settings, data loading, shared state, calculations)
   ===================================================================== */

// ---------------------------------------------------------------- EDIT 1: settings
const CONFIG = {
    ionToken: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJub25jZSI6ImIwdWROWW1EN2FhWEs1em4iLCJqdGkiOiJiMzE5MjQ2MC02OTkxLTRlOTctOTU2OS0wYTE3ZDQ2Y2E1YTQiLCJpZCI6MTg1MzUyLCJzdWIiOiJTaGFzaGFuay1JcHBhZ3VudGEiLCJpc3MiOiJodHRwczovL2FwaS5jZXNpdW0uY29tIiwiYXVkIjoiQWNjZXNzIHRva2VuIiwiaWF0IjoxNzk2OTEzMjg3fQ.ZAwUUkGZJwM517vEkCipBwTr9F6mYxuleXA5JVakno8",
    tilesetName: "Saadiyat",
    assetId: 6253017,
    elementsUrl: "data/saadiyat-elements.json",   // element lookup built from Cesium ion
    scheduleUrl: "data/schedule.json",            // level schedule from NewSCD_TS.xlsx
    maximumScreenSpaceError: 16
};

// ---------------------------------------------------------------- EDIT 2: category classes and colours
const STANDARD_CLASSES = [
    { name: "Walls", color: "red", keywords: ["wall"] },
    { name: "Floors and Slabs", color: "orange", keywords: ["floor", "slab"] },
    { name: "Columns", color: "cyan", keywords: ["column"] },
    { name: "Structural Framing", color: "blue", keywords: ["framing", "beam", "girder", "brace", "truss"] },
   { name: "Foundations", color: "saddlebrown", keywords: ["foundation", "footing", "pile"] },
    { name: "Topography", color: "green", keywords: ["topo", "terrain"] },
    { name: "Stairs", color: "yellow", keywords: ["stair", "runs", "landing"] },
    { name: "Ramps", color: "magenta", keywords: ["ramp"] }
];
const OTHER_CLASS = { name: "Other", color: "lightgrey", keywords: [] };

// ---------------------------------------------------------------- EDIT 3: categories always counted in the volume
// Revit categories listed here are ALWAYS added to the volume, whatever their material says
// and whichever concrete rule is chosen. Every other category is counted only when it is concrete.
// Use the Revit category name exactly as it appears in the info box, e.g. "Structural Columns".
// To go back to "concrete only" for a category, delete its name from the list.
const ALWAYS_COUNT_CATEGORIES = ["Structural Foundations", "Structural Columns"];

// ---------------------------------------------------------------- shared application object
const App = window.App = {
    config: CONFIG,
    classes: STANDARD_CLASSES.concat([OTHER_CLASS]),   // [{name, color, keywords}]
    classByName: {},                                   // name -> class
    meta: {},              // info about the element table (asset, model, concrete basis labels ...)
    schedule: [],          // [{index, seq, level, duration, start:Date, finish:Date, inModel, elevation}]
    modelLevels: [],       // [{name, elevation, schedLevel, mapping}]
    elements: [],          // every element that has geometry in the tileset (see loadData)
    byId: new Map(),       // Cesium ion element id (string) -> element
    projectStart: null,    // Date, first schedule start
    projectFinish: null,   // Date, last schedule finish

    // Everything the user can change. Change it ONLY through App.set().
    state: {
        level: "ALL",            // "ALL" or a schedule index (number)
        category: "ALL",         // "ALL" or a class name from App.classes
        dateFrom: null,          // Date (inclusive)
        dateTo: null,            // Date (inclusive)
        volumeMode: "finish",    // "finish" = whole volume at level finish, "spread" = even over duration
        concreteRule: "extended",// "extended" = material + type name + workset, "strict" = material parameter only
        selectedId: null         // Cesium ion element id of the clicked object, or null
    },

    _listeners: [],
    /** Register fn(state, changedKeys). Called after every App.set(). */
    on(fn) { this._listeners.push(fn); },
    /** Merge a patch into the state and tell every listener which keys changed. */
    set(patch) {
        const changed = [];
        Object.keys(patch).forEach(k => {
            const a = this.state[k], b = patch[k];
            const same = (a instanceof Date && b instanceof Date) ? a.getTime() === b.getTime() : a === b;
            if (!same) { this.state[k] = b; changed.push(k); }
        });
        if (changed.length === 0) return;
        this._listeners.forEach(fn => {
            try { fn(this.state, changed); } catch (e) { console.error(e); }
        });
    }
};
App.classes.forEach(c => { App.classByName[c.name] = c; });

// ---------------------------------------------------------------- small helpers
const DAY_MS = 86400000;
App.parseDate = function (iso) {             // "2027-01-01" -> Date at UTC midnight
    const p = iso.split("-").map(Number);
    return new Date(Date.UTC(p[0], p[1] - 1, p[2]));
};
App.formatDate = function (d) {              // Date -> "01-Jan-27"
    const m = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return String(d.getUTCDate()).padStart(2, "0") + "-" + m[d.getUTCMonth()] + "-" + String(d.getUTCFullYear()).slice(2);
};
App.formatVolume = function (v, decimals) {  // 84664.94 -> "84,665"
    const d = decimals === undefined ? 0 : decimals;
    return Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
};
App.classOfCategory = function (categoryName) {   // Revit category name -> standard class
    const key = String(categoryName || "").toLowerCase().replace(/^ost_/, "").replace(/[^a-z0-9]/g, "");
    for (let i = 0; i < STANDARD_CLASSES.length; i++) {
        if (STANDARD_CLASSES[i].keywords.some(k => key.includes(k))) return STANDARD_CLASSES[i];
    }
    return OTHER_CLASS;
};

// ---------------------------------------------------------------- data loading
App.loadData = async function () {
    const [elementsFile, scheduleFile] = await Promise.all([
        fetch(CONFIG.elementsUrl).then(r => { if (!r.ok) throw new Error("Cannot load " + CONFIG.elementsUrl); return r.json(); }),
        fetch(CONFIG.scheduleUrl).then(r => { if (!r.ok) throw new Error("Cannot load " + CONFIG.scheduleUrl); return r.json(); })
    ]);

    App.meta = elementsFile.meta;
    App.modelLevels = elementsFile.modelLevels;

    App.schedule = scheduleFile.levels.map((s, i) => ({
        index: i, seq: s.seq, level: s.level, duration: s.duration,
        start: App.parseDate(s.start), finish: App.parseDate(s.finish),
        inModel: s.inModel, elevation: s.elevation
    }));
    App.projectStart = new Date(Math.min.apply(null, App.schedule.map(s => s.start.getTime())));
    App.projectFinish = new Date(Math.max.apply(null, App.schedule.map(s => s.finish.getTime())));

    // rows: [id, revitId, ifcGuid, category, level, levelSource, schedLevel, volume,
    //        concrete, material, family, type, baseElev, topElev, schedByPosition]
    App.elements = elementsFile.rows.map(r => {
        const cls = App.classOfCategory(r[3]);
        return {
            id: r[0],                 // Cesium ion element id (string) = feature property "element"
            revitId: r[1],            // Revit Element ID
            ifcGuid: r[2],            // IfcGUID
            category: r[3],           // Revit category, e.g. "Structural Framing"
            cls: cls.name,            // standard class name, e.g. "Structural Framing"
            level: App.modelLevels[r[4]].name,   // level name as stored in the Revit model
            levelSource: r[5],        // which parameter the level came from
            schedLevel: r[6],         // index into App.schedule
            volume: r[7],             // m3
            concrete: r[8],           // 0 not concrete, 1 material parameter, 2 family/type name, 3 workset
            material: r[9],           // material text or null
            family: r[10],
            type: r[11],
            baseElev: r[12],          // m, project elevation of the lowest point
            topElev: r[13],           // m, project elevation of the highest point
            schedByPosition: r[14] === 1   // true = sits far above its Revit level, so scheduled by position
        };
    });
    App.byId = new Map(App.elements.map(e => [e.id, e]));

    App.state.dateFrom = App.projectStart;
    App.state.dateTo = App.projectFinish;
};

// ---------------------------------------------------------------- shared filter rules
/** Is schedule level i inside the chosen date range? (it overlaps the range) */
App.isLevelInRange = function (i) {
    const s = App.schedule[i], st = App.state;
    return s.start.getTime() <= st.dateTo.getTime() && s.finish.getTime() >= st.dateFrom.getTime();
};
/** Is schedule level i picked by the level dropdown? */
App.isLevelSelected = function (i) {
    return App.state.level === "ALL" || App.state.level === i;
};
/** Should this element be drawn in the 3D view? */
App.isElementShown = function (el) {
    const st = App.state;
    if (st.category !== "ALL" && el.cls !== st.category) return false;
    return App.isLevelSelected(el.schedLevel) && App.isLevelInRange(el.schedLevel);
};
/** Is this element's category in the "always counted" list (EDIT 3)? */
App.isAlwaysCounted = function (el) {
    return ALWAYS_COUNT_CATEGORIES.includes(el.category);
};
/** Does this element count as concrete under the chosen rule? */
App.isConcrete = function (el) {
   if (App.isAlwaysCounted(el)) return true;
    return App.state.concreteRule === "strict" ? el.concrete === 1 : el.concrete > 0;
};

/** Short text for the info box: is the volume counted, and why. */
App.countedText = function (el) {
    if (el.concrete > 0 && App.isConcrete(el)) return "Yes - " + App.meta.concreteBasis[el.concrete];
    if (App.isAlwaysCounted(el)) return "Yes - category always counted";
    if (el.concrete > 0) return "No - not under the Material only rule";
    return "No - not concrete";
};

// ---------------------------------------------------------------- shared calculations
/**
 * One row per schedule level that is inside the date range, in schedule order:
 * { index, seq, level, start, finish, duration, inModel, count, volume, cumulative, selected }
 * volume = concrete volume (m3) under the chosen concrete rule and category filter.
 * cumulative runs over the rows returned. selected = picked by the level dropdown.
 */
App.levelRows = function () {
    const st = App.state;
    const volume = App.schedule.map(() => 0), count = App.schedule.map(() => 0);
    App.elements.forEach(el => {
        if (st.category !== "ALL" && el.cls !== st.category) return;
        count[el.schedLevel]++;
        if (App.isConcrete(el)) volume[el.schedLevel] += el.volume;
    });
    let running = 0;
    return App.schedule.filter(s => App.isLevelInRange(s.index)).map(s => {
        running += volume[s.index];
        return {
            index: s.index, seq: s.seq, level: s.level, start: s.start, finish: s.finish, duration: s.duration,
            inModel: s.inModel, count: count[s.index], volume: volume[s.index], cumulative: running,
            selected: App.isLevelSelected(s.index)
        };
    });
};
/**
 * Monthly concrete for the chart: [{ key:"2027-01", label:"Jan-27", year, month, volume, cumulative }]
 * Covers every month from the first start to the last finish of the levels in the date range.
 * Only levels picked by the level dropdown add volume.
 * volumeMode "finish": the whole level volume lands in the month of its finish date.
 * volumeMode "spread": the volume is shared evenly over the days Start..Finish (both included).
 */
App.monthlySeries = function () {
    const rows = App.levelRows();
    if (rows.length === 0) return [];
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const first = new Date(Math.min.apply(null, rows.map(r => r.start.getTime())));
    const last = new Date(Math.max.apply(null, rows.map(r => r.finish.getTime())));
    const months = [], index = {};
    let y = first.getUTCFullYear(), m = first.getUTCMonth();
    while (y < last.getUTCFullYear() || (y === last.getUTCFullYear() && m <= last.getUTCMonth())) {
        const key = y + "-" + String(m + 1).padStart(2, "0");
        index[key] = months.length;
        months.push({ key: key, label: names[m] + "-" + String(y).slice(2), year: y, month: m + 1, volume: 0, cumulative: 0 });
        m++; if (m === 12) { m = 0; y++; }
    }
    const keyOf = d => d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0");
    rows.forEach(r => {
        if (!r.selected || r.volume === 0) return;
        if (App.state.volumeMode === "spread") {
            const days = Math.round((r.finish.getTime() - r.start.getTime()) / DAY_MS) + 1;
            const perDay = r.volume / days;
            for (let t = r.start.getTime(); t <= r.finish.getTime(); t += DAY_MS) {
                months[index[keyOf(new Date(t))]].volume += perDay;
            }
        } else {
            months[index[keyOf(r.finish)]].volume += r.volume;
        }
    });
    let running = 0;
    months.forEach(mo => { running += mo.volume; mo.cumulative = running; });
    return months;
};

/* =====================================================================
   Part 2 of 4: 3D VIEWER  (quadrant 1)
   Cesium model of Saadiyat, coloured by category, with
     - Level dropdown and Category dropdown (top-left)
     - Category Legend (top-right, click a row to show only that category)
     - Info box for the clicked object (bottom-left)
   Everything lives inside App.initViewer so nothing clashes with the other parts.
   ===================================================================== */

App.initViewer = async function () {

    // ---------------------------------------------------------------- EDIT 3: viewer settings
    const VIEW = {
        homeHeading: 35,          // degrees, compass direction the camera looks towards (0 = north)
        homePitch: -30,           // degrees, how steeply the camera looks down (-90 = straight down)
        homeRangeFactor: 1.75,    // camera distance as a multiple of the model radius (smaller = closer)
        levelPitch: -50,          // camera tilt when a single level is picked
        levelRangeFactor: 1.6,    // camera distance when a single level is picked
        flySeconds: 1.5,          // length of the camera flights
        shadeFaces: true          // darker vertical faces so the shapes read better
    };

    const q1 = document.getElementById("q1");
    const state = App.state;

    // ---------------------------------------------------------------- small helpers
    /** Create an element: viewer_el("div", "class-name", "text") */
    function viewer_el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }
    function viewer_toRadians(deg) { return Cesium.Math.toRadians(deg); }

    /** Show a readable error inside quadrant 1. */
    function viewer_showError(message) {
        const box = viewer_el("div", "v-error");
        box.appendChild(viewer_el("b", null, "The 3D model could not be loaded."));
        box.appendChild(viewer_el("div", null, message));
        q1.appendChild(box);
    }

    // ---------------------------------------------------------------- colours of the standard classes
    const colorByClass = {};      // class name -> Cesium.Color
    App.classes.forEach(c => { colorByClass[c.name] = Cesium.Color.fromCssColorString(c.color); });

    // Number of model elements per class and per schedule level (for the legend and dropdowns).
    const countByClass = {};
    const countByLevel = App.schedule.map(() => 0);
    App.elements.forEach(el => {
        countByClass[el.cls] = (countByClass[el.cls] || 0) + 1;
        countByLevel[el.schedLevel]++;
    });
    const classesInModel = App.classes.filter(c => countByClass[c.name] > 0);

    // ---------------------------------------------------------------- the Cesium viewer
    Cesium.Ion.defaultAccessToken = App.config.ionToken;
    let viewer, tileset;
    try {
        viewer = new Cesium.Viewer("cesiumContainer", {
            animation: false,
            timeline: false,
            infoBox: false,
            selectionIndicator: false,
            baseLayerPicker: false,
            geocoder: false,
            homeButton: false,
            sceneModePicker: false,
            navigationHelpButton: false,
            navigationInstructionsInitiallyVisible: false,
            fullscreenButton: false,
            baseLayer: Cesium.ImageryLayer.fromWorldImagery()
        });
        App.viewer = viewer;

        tileset = await Cesium.Cesium3DTileset.fromIonAssetId(App.config.assetId);
        tileset.maximumScreenSpaceError = App.config.maximumScreenSpaceError;
        viewer.scene.primitives.add(tileset);
        App.tileset = tileset;
    } catch (error) {
        console.error(error);
        viewer_showError(error && error.message ? error.message : String(error));
        return;
    }

    // ---------------------------------------------------------------- category names stored in the tileset
    // Each object carries a number in "category"; the tileset metadata lists the matching names.
    const categoryNameById = {};
    try {
        const md = tileset.metadata;
        if (md && md.hasProperty("categoryIds") && md.hasProperty("categoryNames")) {
            const ids = md.getProperty("categoryIds"), names = md.getProperty("categoryNames");
            for (let i = 0; i < ids.length; i++) categoryNameById[String(ids[i])] = names[i];
        }
    } catch (e) {
        console.warn("Category list not found in the tileset metadata", e);
    }

    // ---------------------------------------------------------------- object -> element lookup (cached)
    // featureInfo remembers, for every 3D object, its element id and element record,
    // so the style below only does cheap lookups when the filters change.
    const featureInfo = new WeakMap();
    function viewer_infoOf(feature) {
        let info = featureInfo.get(feature);
        if (info) return info;
        let id = null, el = null, cls = App.classByName.Other;
        try {
            const raw = feature.getProperty("element");
            if (raw !== undefined && raw !== null) id = String(raw);
        } catch (e) { /* no element property */ }
        if (id !== null) el = App.byId.get(id) || null;
        if (el) {
            cls = App.classByName[el.cls] || cls;
        } else {
            let catName;
            try {
                const c = feature.getProperty("category");
                if (c !== undefined && c !== null) catName = categoryNameById[String(c)] || String(c);
            } catch (e) { /* no category property */ }
            cls = App.classOfCategory(catName);
        }
        info = { id: id, el: el, cls: cls.name, color: colorByClass[cls.name] };
        featureInfo.set(feature, info);
        return info;
    }

    // ---------------------------------------------------------------- what is visible right now
    // Worked out once per state change (16 levels), then each object is a quick look-up.
    const levelVisible = App.schedule.map(() => true);
    function viewer_updateVisibleLevels() {
        for (let i = 0; i < levelVisible.length; i++) {
            levelVisible[i] = App.isLevelSelected(i) && App.isLevelInRange(i);
        }
    }
    /** Same rule as App.isElementShown, using the pre-computed level list. */
    function viewer_isShown(info) {
        if (state.category !== "ALL" && info.cls !== state.category) return false;
        if (info.el) return levelVisible[info.el.schedLevel];
        // Object not in the element table: only shown when no level is picked.
        return state.level === "ALL";
    }

    // ---------------------------------------------------------------- style: colour + show
    tileset.colorBlendMode = Cesium.Cesium3DTileColorBlendMode.HIGHLIGHT;
    tileset.customShader = viewer_makeShader();

    const style = new Cesium.Cesium3DTileStyle();
    style.show = {
        evaluate: function (feature) { return viewer_isShown(viewer_infoOf(feature)); }
    };
    style.color = {
        evaluateColor: function (feature, result) {
            const info = viewer_infoOf(feature);
            if (state.selectedId !== null && info.id === state.selectedId) {
                return Cesium.Color.clone(Cesium.Color.WHITE, result);
            }
            return Cesium.Color.clone(info.color, result);
        }
    };
    viewer_updateVisibleLevels();
    tileset.style = style;

    // Ask Cesium to evaluate the style again, at most once per animation frame
    // (the Play button changes the date many times per second).
    let restylePending = false;
    function viewer_restyle() {
        if (restylePending) return;
        restylePending = true;
        requestAnimationFrame(function () {
            restylePending = false;
            tileset.makeStyleDirty();
            viewer.scene.requestRender();
        });
    }

    /** Unlit colours with a little face shading (same idea as the published viewer). */
    function viewer_makeShader() {
        const upWC = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(tileset.boundingSphere.center, new Cesium.Cartesian3());
        const eastWC = Cesium.Cartesian3.normalize(
            Cesium.Cartesian3.cross(Cesium.Cartesian3.UNIT_Z, upWC, new Cesium.Cartesian3()), new Cesium.Cartesian3());
        return new Cesium.CustomShader({
            lightingModel: Cesium.LightingModel.UNLIT,
            uniforms: {
                u_upWC: { type: Cesium.UniformType.VEC3, value: upWC },
                u_eastWC: { type: Cesium.UniformType.VEC3, value: eastWC },
                u_shadeFaces: { type: Cesium.UniformType.BOOL, value: VIEW.shadeFaces }
            },
            fragmentShaderText: `
                void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material)
                {
                    float shade = 1.0;
                    if (u_shadeFaces)
                    {
                        vec3 positionEC = fsInput.attributes.positionEC;
                        vec3 faceCross = cross(dFdx(positionEC), dFdy(positionEC));
                        if (length(faceCross) > 0.0)
                        {
                            vec3 n = normalize(faceCross);
                            vec3 upEC = normalize(czm_viewRotation * u_upWC);
                            vec3 eastEC = normalize(czm_viewRotation * u_eastWC);
                            float up = dot(n, upEC);
                            float east = dot(n, eastEC);
                            float north = max(0.0, 1.0 - up * up - east * east);
                            // flat faces 100%, east/west walls about 90%, north/south walls about 80%
                            shade = up * up + 0.79 * east * east + 0.61 * north;
                        }
                    }
                    material.diffuse = vec3(shade);
                }
            `
        });
    }

    // ---------------------------------------------------------------- camera: home view and level views
    // The tileset's own bounding sphere is a large 2 km box, so use the box of the real geometry.
    let modelSphere = tileset.boundingSphere;
    try {
        if (tileset.root.contentBoundingVolume && tileset.root.contentBoundingVolume.boundingSphere) {
            modelSphere = tileset.root.contentBoundingVolume.boundingSphere;
        }
    } catch (e) { /* keep the tileset sphere */ }

    function viewer_homeView(seconds) {
        viewer.camera.flyToBoundingSphere(modelSphere, {
            duration: seconds,
            offset: new Cesium.HeadingPitchRange(viewer_toRadians(VIEW.homeHeading), viewer_toRadians(VIEW.homePitch),
                modelSphere.radius * VIEW.homeRangeFactor)
        });
    }

    // Model elevation (m) -> height in the tileset's local frame: local z = elevation + elevationOffset.
    const elevationOffset = typeof App.meta.elevationOffset === "number" ? App.meta.elevationOffset : 0;
    const levelBand = App.schedule.map(s => {
        const bases = [], tops = [];
        App.elements.forEach(el => { if (el.schedLevel === s.index) { bases.push(el.baseElev); tops.push(el.topElev); } });
        if (bases.length === 0) return null;
        bases.sort((a, b) => a - b); tops.sort((a, b) => a - b);
        // 10% / 90% so a few very tall or very low objects do not stretch the band
        return { low: bases[Math.floor(bases.length * 0.1)], high: tops[Math.min(tops.length - 1, Math.floor(tops.length * 0.9))] };
    });

    /** Bounding sphere around one level: model footprint, centred on that level's height. */
    function viewer_levelSphere(index) {
        const band = levelBand[index];
        if (!band) return null;
        const frame = tileset.root.computedTransform;
        const toLocal = Cesium.Matrix4.inverseTransformation(frame, new Cesium.Matrix4());
        const centerLocal = Cesium.Matrix4.multiplyByPoint(toLocal, modelSphere.center, new Cesium.Cartesian3());
        centerLocal.z = (band.low + band.high) / 2 + elevationOffset;
        const center = Cesium.Matrix4.multiplyByPoint(frame, centerLocal, new Cesium.Cartesian3());
        return new Cesium.BoundingSphere(center, modelSphere.radius);
    }
    function viewer_flyToLevel(index) {
        const sphere = viewer_levelSphere(index);
        if (!sphere) return;   // level without model elements: keep the camera
        viewer.camera.flyToBoundingSphere(sphere, {
            duration: VIEW.flySeconds,
            offset: new Cesium.HeadingPitchRange(viewer_toRadians(VIEW.homeHeading), viewer_toRadians(VIEW.levelPitch),
                sphere.radius * VIEW.levelRangeFactor)
        });
    }

    viewer_homeView(0);

    // ---------------------------------------------------------------- controls (top-left)
    const controls = viewer_el("div", "v-controls");

    const levelSelect = viewer_el("select", "v-select");
    levelSelect.title = "Show one level of the schedule";
    levelSelect.add(new Option("All levels", "ALL"));
    App.schedule.forEach(s => {
        const n = countByLevel[s.index];
        const label = s.level + (n > 0 ? " (" + App.formatVolume(n) + ")" : " (no model elements)");
        levelSelect.add(new Option(label, String(s.index)));
    });
    levelSelect.addEventListener("change", function () {
        App.set({ level: this.value === "ALL" ? "ALL" : Number(this.value) });
    });

    const categorySelect = viewer_el("select", "v-select");
    categorySelect.title = "Show one category";
    categorySelect.add(new Option("All Categories", "ALL"));
    classesInModel.forEach(c => categorySelect.add(new Option(c.name, c.name)));
    categorySelect.addEventListener("change", function () { App.set({ category: this.value }); });

    const resetButton = viewer_el("button", "v-button", "Reset view");
    resetButton.type = "button";
    resetButton.title = "Back to the view of the whole model";
    resetButton.addEventListener("click", function () { viewer_homeView(VIEW.flySeconds); });

    controls.appendChild(levelSelect);
    controls.appendChild(categorySelect);
    controls.appendChild(resetButton);
    q1.appendChild(controls);

    // ---------------------------------------------------------------- category legend (top-right)
    const legend = viewer_el("div", "v-legend");
    const legendTitle = viewer_el("button", "v-legend-title", "Category Legend");
    legendTitle.type = "button";
    legendTitle.title = "Click to fold / unfold the legend";
    legendTitle.addEventListener("click", function () { legend.classList.toggle("v-folded"); });
    legend.appendChild(legendTitle);
    const legendRows = {};   // class name -> row element
    const legendBody = viewer_el("div", "v-legend-body");
    classesInModel.forEach(c => {
        const row = viewer_el("button", "v-legend-row");
        row.type = "button";
        row.title = "Click to show only " + c.name + " (click again to show all)";
        const swatch = viewer_el("span", "v-swatch");
        swatch.style.background = colorByClass[c.name].toCssColorString();
        row.appendChild(swatch);
        row.appendChild(viewer_el("span", "v-legend-name", c.name));
        row.appendChild(viewer_el("span", "v-legend-count", App.formatVolume(countByClass[c.name])));
        row.addEventListener("click", function () {
            App.set({ category: state.category === c.name ? "ALL" : c.name });
        });
        legendRows[c.name] = row;
        legendBody.appendChild(row);
    });
    legend.appendChild(legendBody);
    q1.appendChild(legend);

    // ---------------------------------------------------------------- info box (bottom-left)
    const infoBox = viewer_el("div", "v-info");
    q1.appendChild(infoBox);

    function viewer_showEmptyInfo() {
        infoBox.innerHTML = "";
        infoBox.classList.remove("v-open");
        infoBox.appendChild(viewer_el("div", "v-info-empty", "No object selected"));
    }

    /** Start a filled info box with its title bar and close (x) button. Returns the body element. */
    function viewer_startInfo(title) {
        infoBox.innerHTML = "";
        infoBox.classList.add("v-open");
        const head = viewer_el("div", "v-info-head");
        head.appendChild(viewer_el("span", "v-info-title", title));
        const close = viewer_el("button", "v-info-close", "\u00d7");
        close.type = "button";
        close.title = "Close";
        close.setAttribute("aria-label", "Close");
        close.addEventListener("click", function () { App.set({ selectedId: null }); });
        head.appendChild(close);
        infoBox.appendChild(head);
        const body = viewer_el("div", "v-info-body");
        infoBox.appendChild(body);
        return body;
    }
    function viewer_heading(body, text) { body.appendChild(viewer_el("div", "v-info-group", text)); }
    /** One label / value row. value may be text or a DOM node; extraClass is optional. */
    function viewer_row(body, label, value, extraClass) {
        const row = viewer_el("div", "v-info-row");
        row.appendChild(viewer_el("span", "v-info-label", label));
        const v = viewer_el("span", "v-info-value" + (extraClass ? " " + extraClass : ""));
        if (value instanceof Node) v.appendChild(value);
        else v.textContent = (value === undefined || value === null || value === "") ? "-" : String(value);
        row.appendChild(v);
        body.appendChild(row);
    }
    /** "12.34 m3" with a real superscript 3 */
    function viewer_volumeNode(volume) {
        const span = viewer_el("span", null, Number(volume).toFixed(2) + " m");
        span.appendChild(viewer_el("sup", null, "3"));
        return span;
    }

    /** Info box for an element found in App.byId (compact: about 10 rows, no scrolling at 1366x768) */
    function viewer_showElementInfo(el) {
        const body = viewer_startInfo(el.family ? el.family : "Selected object");

        // model details
        viewer_row(body, "Model", App.meta.tileset + " / " + App.meta.model + " (ion asset " + App.meta.assetId + ")");
        viewer_row(body, "Family / Type", (el.family || "-") + " / " + (el.type || "-"));
        if (el.material) viewer_row(body, "Material", el.material);

        // category
        viewer_row(body, "Category", el.cls + " (Revit: " + el.category + ")");

        // identity
        viewer_row(body, "Revit Element ID", el.revitId);
        viewer_row(body, "IfcGUID", el.ifcGuid, "v-mono");

        // level
        viewer_row(body, "Level name", el.level);
        const s = App.schedule[el.schedLevel];
        if (s) viewer_row(body, "Schedule level", s.level + " (" + App.formatDate(s.start) + " - " + App.formatDate(s.finish) + ")");
        if (el.schedByPosition) {
            // the schedule level was taken from the element's height, not from its Revit level
            const revitLevel = App.modelLevels.find(m => m.name === el.level);
            const above = revitLevel ? (el.baseElev - revitLevel.elevation).toFixed(1) + " m above its Revit level" : "away from its Revit level";
            body.appendChild(viewer_el("div", "v-info-note", "Scheduled by position: this element sits " + above + "."));
        }

        // volume
        viewer_row(body, "Volume", viewer_volumeNode(el.volume));
        const basis = App.meta.concreteBasis ? App.meta.concreteBasis[el.concrete] : "";
        viewer_row(body, "Concrete", (el.concrete > 0 ? "Yes" : "No") + (el.concrete > 0 && basis ? " - " + basis : ""));
    }

    /** Info box for an object that is not in the element table: ask Cesium ion directly. */
    async function viewer_showLiveInfo(id, feature) {
        let body = viewer_startInfo("Selected object");
        viewer_row(body, "Element id", id);
        viewer_row(body, "Status", "Looking up details in Cesium ion ...");
        let data = null;
        try {
            if (Cesium.IonAssetElementService) {
                // newer Cesium builds have a ready-made service for this
                const service = Cesium.IonAssetElementService.fromAssetId(App.config.assetId);
                data = await service.getElement(id);
            } else {
                const url = "https://api.cesium.com/v1/assets/" + App.config.assetId + "/elements/" + encodeURIComponent(id);
                const response = await fetch(url, { headers: { Authorization: "Bearer " + App.config.ionToken } });
                if (response.ok) data = await response.json();
            }
        } catch (e) {
            console.warn("Live element lookup failed", e);
        }
        if (state.selectedId !== id) return;   // the user clicked something else meanwhile

        body = viewer_startInfo(data && data.label ? data.label : "Selected object");
        const props = (data && data.properties) || {};
        const pick = key => (props[key] ? props[key].displayValue : undefined);
        const info = viewer_infoOf(feature);

        viewer_heading(body, "Model details");
        viewer_row(body, "Tileset", App.meta.tileset);
        viewer_row(body, "Revit model", App.meta.model);
        viewer_row(body, "Cesium ion asset", App.meta.assetId);
        viewer_heading(body, "Category");
        viewer_row(body, "Standard class", info.cls);
        viewer_row(body, "Revit category", pick("Category"));
        viewer_heading(body, "Identity");
        viewer_row(body, "Element id", id);
        viewer_row(body, "Revit Element ID", pick("Revit.Element Identifier"));
        viewer_row(body, "IfcGUID", pick("IFC Parameters.IfcGUID"));
        if (!data) viewer_row(body, "Note", "Details could not be loaded from Cesium ion.");
    }

    // ---------------------------------------------------------------- picking
    let pickedFeature = null;   // last clicked 3D object (needed for the live look-up)

    /** Select whatever is under a screen position (Cartesian2). Returns the element id or null. */
    function viewer_pickAt(position) {
        const picked = viewer.scene.pick(position);
        if (picked instanceof Cesium.Cesium3DTileFeature && picked.tileset === tileset) {
            const info = viewer_infoOf(picked);
            pickedFeature = picked;
            App.set({ selectedId: info.id });
            return info.id;
        }
        pickedFeature = null;
        App.set({ selectedId: null });
        return null;
    }
    App.viewerPickAt = function (x, y) { return viewer_pickAt(new Cesium.Cartesian2(x, y)); };  // for testing

    const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction(function (movement) { viewer_pickAt(movement.position); },
        Cesium.ScreenSpaceEventType.LEFT_CLICK);

    function viewer_updateInfo() {
        const id = state.selectedId;
        if (id === null) { viewer_showEmptyInfo(); return; }
        const el = App.byId.get(id);
        if (el) viewer_showElementInfo(el);
        else if (pickedFeature) viewer_showLiveInfo(id, pickedFeature);
        else { const body = viewer_startInfo("Selected object"); viewer_row(body, "Element id", id); }
    }

    // ---------------------------------------------------------------- keep the controls in step with the state
    function viewer_syncControls() {
        levelSelect.value = state.level === "ALL" ? "ALL" : String(state.level);
        categorySelect.value = state.category;
        Object.keys(legendRows).forEach(name => {
            legendRows[name].classList.toggle("v-active", state.category === name);
            legendRows[name].classList.toggle("v-dimmed", state.category !== "ALL" && state.category !== name);
        });
    }

    /** Is the selected object still visible after a filter change? */
    function viewer_selectionStillShown() {
        if (state.selectedId === null) return true;
        const el = App.byId.get(state.selectedId);
        if (el) return App.isElementShown(el);
        return pickedFeature ? viewer_isShown(viewer_infoOf(pickedFeature)) : true;
    }

    App.on(function (st, changed) {
        const has = key => changed.indexOf(key) >= 0;
        const filterChanged = has("level") || has("category") || has("dateFrom") || has("dateTo");
        if (filterChanged) viewer_updateVisibleLevels();
        if (filterChanged || has("selectedId")) viewer_restyle();
        if (has("level") || has("category")) viewer_syncControls();
        if (has("level")) {
            if (st.level === "ALL") viewer_homeView(VIEW.flySeconds);
            else viewer_flyToLevel(st.level);
        }
        if (has("selectedId")) viewer_updateInfo();
        if ((filterChanged || has("selectedId")) && !viewer_selectionStillShown()) {
            // clear after the other listeners have seen this change
            Promise.resolve().then(() => App.set({ selectedId: null }));
        }
    });

    viewer_syncControls();
    viewer_updateInfo();
};

/* =====================================================================
   Part 3 of 4: DATE RANGE, GANTT, CONCRETE CHART, LEVEL TABLE
   Everything outside the 3D quadrant:
     #date-bar  From / To dates, two-handle slider, Play and Reset
     #q2        Gantt "Timeline" (one row per schedule level)
     #q3        Monthly concrete bars + cumulative line (hand-drawn SVG)
     #q4        Level table with a Total row
   All numbers come from App.levelRows() and App.monthlySeries() (Part 1).
   ===================================================================== */
App.initCharts = function () {

    // =================================================================
    // SECTION 0: small shared helpers
    // =================================================================
    const DAY = 86400000;
    const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const PLAY_SECONDS = 25;          // EDIT: how long the Play sweep takes from start to finish
    const PLAY_TICKS_PER_SECOND = 10; // EDIT: screen updates per second while playing

    const start = App.projectStart, finish = App.projectFinish;
    const totalDays = Math.round((finish - start) / DAY);

    /** Make an HTML element: make("div", {class: "x"}, "text") */
    function make(tag, attrs, text) {
        const e = document.createElement(tag);
        Object.keys(attrs || {}).forEach(k => e.setAttribute(k, attrs[k]));
        if (text !== undefined) e.textContent = text;
        return e;
    }
    /** Escape text before putting it into an SVG/HTML string. */
    function esc(s) {
        return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }
    /** Date -> "2027-01-01" (for <input type="date">) */
    function isoOf(d) { return d.toISOString().slice(0, 10); }
    /** Day number (0 = project start) <-> Date */
    function dayOf(d) { return Math.round((d - start) / DAY); }
    function dateOfDay(n) { return new Date(start.getTime() + n * DAY); }
    /** Short number for chart labels: 7, 830, 1.7K, 47K, 1.2M (never "0K" for small values) */
    function compact(v) {
        const a = Math.abs(v);
        if (a === 0) return "0";
        if (a < 1) return "<1";
        if (a < 1000) return String(Math.round(v));
        if (a < 9950) return (v / 1000).toFixed(1).replace(/\.0$/, "") + "K";
        if (a < 999500) return Math.round(v / 1000) + "K";
        return (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    }
    /** Click on a level (Gantt bar, label or table row): pick it, or go back to "ALL" if it was already picked. */
    function toggleLevel(i) {
        App.set({ level: App.state.level === i ? "ALL" : i });
    }
    /** Index of the schedule level of the object picked in 3D (or -1). */
    function selectedObjectLevel() {
        const el = App.state.selectedId ? App.byId.get(App.state.selectedId) : null;
        return el ? el.schedLevel : -1;
    }
    /** One floating tooltip per panel. show(html, mouseEvent) / hide() */
    function makeTooltip(panel) {
        const tip = make("div", { class: "tip", role: "tooltip" });
        tip.hidden = true;
        panel.appendChild(tip);
        return {
            show(html, ev) {
                tip.innerHTML = html;
                tip.hidden = false;
                const w = tip.offsetWidth, h = tip.offsetHeight;
                let x = ev.clientX + 14, y = ev.clientY + 14;
                if (x + w > window.innerWidth - 4) x = ev.clientX - w - 14;
                if (y + h > window.innerHeight - 4) y = ev.clientY - h - 14;
                tip.style.left = Math.max(4, x) + "px";
                tip.style.top = Math.max(4, y) + "px";
            },
            hide() { tip.hidden = true; }
        };
    }
    /** Width of a text in pixels with the page font (used to size the Gantt label column). */
    const measureCanvas = document.createElement("canvas").getContext("2d");
    function textWidth(text, px, weight) {
        const font = getComputedStyle(document.body).fontFamily;
        measureCanvas.font = (weight || "normal") + " " + px + "px " + font;
        return measureCanvas.measureText(text).width;
    }

    // =================================================================
    // SECTION 1: DATE BAR  (#date-bar)
    // =================================================================
    const bar = document.getElementById("date-bar");
    bar.innerHTML = `
        <div class="db-row">
            <label class="db-date">From <input type="date" id="db-from"></label>
            <label class="db-date">To <input type="date" id="db-to"></label>
            <span class="db-words" id="db-words"></span>
            <span class="db-buttons">
                <button type="button" id="db-play" title="Build the model up over time: moves the To date from the From date to the project finish">Play</button>
                <button type="button" id="db-reset" title="Show the full project period and all levels">Reset</button>
            </span>
        </div>
        <div class="db-slider" id="db-slider">
            <div class="db-track"></div>
            <div class="db-fill" id="db-fill"></div>
            <input type="range" id="db-range-from" aria-label="From date" min="0" step="1">
            <input type="range" id="db-range-to" aria-label="To date" min="0" step="1">
        </div>`;
    const inFrom = bar.querySelector("#db-from"), inTo = bar.querySelector("#db-to");
    const rgFrom = bar.querySelector("#db-range-from"), rgTo = bar.querySelector("#db-range-to");
    const fill = bar.querySelector("#db-fill"), words = bar.querySelector("#db-words");
    const btnPlay = bar.querySelector("#db-play"), btnReset = bar.querySelector("#db-reset");
    [inFrom, inTo].forEach(i => { i.min = isoOf(start); i.max = isoOf(finish); });
    [rgFrom, rgTo].forEach(r => { r.max = String(totalDays); });

    /** Put the state dates into the inputs and the slider. */
    function renderDateBar() {
        const st = App.state;
        const a = dayOf(st.dateFrom), b = dayOf(st.dateTo);
        if (inFrom.value !== isoOf(st.dateFrom)) inFrom.value = isoOf(st.dateFrom);
        if (inTo.value !== isoOf(st.dateTo)) inTo.value = isoOf(st.dateTo);
        rgFrom.value = String(a);
        rgTo.value = String(b);
        fill.style.left = (a / totalDays * 100) + "%";
        fill.style.width = ((b - a) / totalDays * 100) + "%";
        // keep the From handle on top when both handles sit at the far right
        rgFrom.style.zIndex = a > totalDays - 2 ? "3" : "";
        words.textContent = App.formatDate(st.dateFrom) + " to " + App.formatDate(st.dateTo) +
            " (" + (b - a) + " days)";   // finish minus start, like the Excel durations
    }
    /** Send new dates to the state. 'which' = the end the user moved; it is held back so From never passes To. */
    function setDates(from, to, which) {
        if (from < start) from = start;
        if (to > finish) to = finish;
        if (from > to) { if (which === "from") from = to; else to = from; }
        App.set({ dateFrom: from, dateTo: to });
        renderDateBar();   // also correct the control that was pushed past the other one
    }
    inFrom.addEventListener("change", () => {
        if (!inFrom.value) return renderDateBar();
        stopPlay(); setDates(App.parseDate(inFrom.value), App.state.dateTo, "from");
    });
    inTo.addEventListener("change", () => {
        if (!inTo.value) return renderDateBar();
        stopPlay(); setDates(App.state.dateFrom, App.parseDate(inTo.value), "to");
    });
    rgFrom.addEventListener("input", () => {
        stopPlay(); setDates(dateOfDay(+rgFrom.value), App.state.dateTo, "from");
    });
    rgTo.addEventListener("input", () => {
        stopPlay(); setDates(App.state.dateFrom, dateOfDay(+rgTo.value), "to");
    });

    // ---- Play / Pause: move the To date forward a few days every tick
    let playTimer = null;
    function stopPlay() {
        if (playTimer) { clearInterval(playTimer); playTimer = null; }
        btnPlay.textContent = "Play";
        btnPlay.setAttribute("aria-pressed", "false");
    }
    function startPlay() {
        const st = App.state;
        // start again from the From date when the sweep is already at the end
        if (st.dateTo.getTime() >= finish.getTime()) App.set({ dateTo: st.dateFrom });
        renderDateBar();
        const stepDays = Math.max(1, totalDays / (PLAY_SECONDS * PLAY_TICKS_PER_SECOND));
        let day = dayOf(App.state.dateTo);
        btnPlay.textContent = "Pause";
        btnPlay.setAttribute("aria-pressed", "true");
        playTimer = setInterval(() => {
            day = Math.min(totalDays, day + stepDays);
            App.set({ dateTo: dateOfDay(Math.round(day)) });
            renderDateBar();
            if (day >= totalDays) stopPlay();
        }, 1000 / PLAY_TICKS_PER_SECOND);
    }
    btnPlay.addEventListener("click", () => { if (playTimer) stopPlay(); else startPlay(); });
    btnReset.addEventListener("click", () => {
        stopPlay();
        App.set({ dateFrom: start, dateTo: finish, level: "ALL" });
        renderDateBar();
    });

    // =================================================================
    // SECTION 2: GANTT  (#q2)  - plain HTML positioned by percentages
    // =================================================================
    const q2 = document.getElementById("q2");
    q2.innerHTML = `
        <div class="panel-head"><span class="panel-title">Timeline</span>
            <span class="panel-hint">Click a bar or level name to show only that level</span></div>
        <div class="g-body" id="g-body">
            <div class="g-axis"><div class="g-axis-track" id="g-axis"></div></div>
            <div class="g-rows" id="g-rows"></div>
            <div class="g-grid" id="g-grid"></div>
        </div>`;
    const gBody = q2.querySelector("#g-body"), gAxis = q2.querySelector("#g-axis");
    const gRows = q2.querySelector("#g-rows"), gGrid = q2.querySelector("#g-grid");
    const gTip = makeTooltip(q2);

    // Time axis: from the 1st of the start month to the 1st of the month after the finish
    const axisStart = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
    const axisEnd = new Date(Date.UTC(finish.getUTCFullYear(), finish.getUTCMonth() + 1, 1));
    const axisMonths = [];
    for (let d = new Date(axisStart); d < axisEnd; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
        axisMonths.push(d);
    }
    /** Date -> horizontal position in % of the time track */
    function pct(d) { return (d - axisStart) / (axisEnd - axisStart) * 100; }

    // Level rows (built once; render() only changes classes)
    const gLabelPx = Math.ceil(Math.max.apply(null, App.schedule.map(s => textWidth(s.level, 12, "700")))) + 14;
    gBody.style.setProperty("--g-label", gLabelPx + "px");
    const gRowEls = App.schedule.map(s => {
        const row = make("div", { class: "g-row", "data-i": s.index });
        const label = make("button", { type: "button", class: "g-label", title: "Show only " + s.level }, s.level);
        const track = make("div", { class: "g-track" });
        const barEl = make("div", { class: "g-bar", tabindex: "-1" });
        barEl.style.left = pct(s.start) + "%";
        barEl.style.width = (pct(new Date(s.finish.getTime() + DAY)) - pct(s.start)) + "%";
        track.appendChild(barEl);
        row.appendChild(label);
        row.appendChild(track);
        gRows.appendChild(row);
        label.addEventListener("click", () => toggleLevel(s.index));
        barEl.addEventListener("click", () => toggleLevel(s.index));
        barEl.addEventListener("mousemove", ev => gTip.show(ganttTipHtml(s.index), ev));
        barEl.addEventListener("mouseleave", () => gTip.hide());
        return { row, barEl };
    });
    let gVolumes = {}, gCounts = {};   // schedule index -> concrete volume / element count (from App.levelRows), only levels in range
    function ganttTipHtml(i) {
        const s = App.schedule[i];
        const vol = (i in gVolumes) ? App.formatVolume(gVolumes[i], 0) + " m³" : "outside the chosen dates";
        return "<b>" + esc(s.level) + "</b><br>Start: " + App.formatDate(s.start) +
            "<br>Finish: " + App.formatDate(s.finish) + "<br>Duration: " + s.duration + " days" +
            "<br>Concrete: " + vol + (gCounts[i] === 0 ? "<br><i>No model elements on this level</i>" : "");
    }

    /** Month ticks + dashed lines; label every 1st, 2nd or 3rd month depending on the width. */
    function layoutGanttAxis() {
        const trackPx = gAxis.clientWidth || 300;
        const labelPx = textWidth("Mmm-27", 11) + 8;
        const every = [1, 2, 3, 4, 6].find(n => trackPx / axisMonths.length * n >= labelPx) || 6;
        let axisHtml = "", gridHtml = "";
        axisMonths.forEach((d, k) => {
            const x = pct(d);
            if (k % every === 0) {
                axisHtml += `<span class="g-tick" style="left:${x}%">${MONTHS[d.getUTCMonth()]}-${String(d.getUTCFullYear()).slice(2)}</span>`;
            }
            if (k > 0) gridHtml += `<div class="g-line${k % every === 0 ? "" : " minor"}" style="left:${x}%"></div>`;
        });
        gAxis.innerHTML = axisHtml + `<span class="g-now-label" id="g-now-label"></span>`;
        gGrid.innerHTML = gridHtml + `<div class="g-now" id="g-now"></div>`;
    }
    function renderGantt(rows) {
        gVolumes = {}; gCounts = {};
        rows.forEach(r => { gVolumes[r.index] = r.volume; gCounts[r.index] = r.count; });
        const st = App.state, picked = st.level, objLevel = selectedObjectLevel();
        App.schedule.forEach((s, i) => {
            const g = gRowEls[i];
            g.row.classList.toggle("out-of-range", !App.isLevelInRange(i));
            g.row.classList.toggle("picked", picked === i);
            g.row.classList.toggle("dimmed", picked !== "ALL" && picked !== i);
            g.row.classList.toggle("has-object", objLevel === i);
        });
        // "to date" marker when the range ends before the project finish
        const now = q2.querySelector("#g-now"), nowLabel = q2.querySelector("#g-now-label");
        const show = st.dateTo.getTime() < finish.getTime();
        const x = pct(new Date(st.dateTo.getTime() + DAY)) + "%";
        now.hidden = nowLabel.hidden = !show;
        now.style.left = nowLabel.style.left = x;
        nowLabel.textContent = "to " + App.formatDate(st.dateTo);
        // keep the label inside the panel: put it left of the line when it would run off the right edge
        nowLabel.classList.remove("flip");
        const ticks = gAxis.querySelectorAll(".g-tick");
        ticks.forEach(t => { t.style.visibility = ""; });
        if (!show) return;
        const axisBox = gAxis.getBoundingClientRect();
        if (nowLabel.getBoundingClientRect().right > axisBox.right) nowLabel.classList.add("flip");
        // hide any month label that the marker label would cover
        const lb = nowLabel.getBoundingClientRect();
        ticks.forEach(t => {
            const tb = t.getBoundingClientRect();
            if (tb.right > lb.left - 3 && tb.left < lb.right + 3) t.style.visibility = "hidden";
        });
    }

    // =================================================================
    // SECTION 3: MONTHLY CONCRETE CHART  (#q3)  - hand-drawn SVG
    // =================================================================
    const q3 = document.getElementById("q3");
    q3.innerHTML = `
        <div class="panel-head">
            <span class="panel-title">Concrete by month</span>
            <span class="c-total" id="c-total"></span>
            <span class="c-toggles">
                <span class="seg" role="group" aria-label="Volume timing">
                    <span class="seg-label">Volume timing:</span>
                    <button type="button" data-key="volumeMode" data-value="finish"
                        title="At level finish: the whole volume of a level is counted in the month the level finishes (same as the Power BI report)">At level finish</button>
                    <button type="button" data-key="volumeMode" data-value="spread"
                        title="Spread over duration: the volume of a level is shared evenly over the days from its start to its finish">Spread over duration</button>
                </span>
                <span class="seg" role="group" aria-label="Concrete rule">
                    <span class="seg-label">Concrete rule:</span>
                    <button type="button" data-key="concreteRule" data-value="extended"
                        title="Extended: an element is concrete when its material parameter says concrete, otherwise when its family/type name says concrete, otherwise when it is on the concrete workset">Extended</button>
                    <button type="button" data-key="concreteRule" data-value="strict"
                        title="Material only: only elements whose Revit material parameter says concrete. Most floors and beams have no material, so this total is far lower">Material only</button>
                </span>
            </span>
        </div>
        <div class="c-plot" id="c-plot"><svg id="c-svg" role="img" aria-label="Concrete volume by month"></svg></div>`;
    const cPlot = q3.querySelector("#c-plot"), cSvg = q3.querySelector("#c-svg"), cTotal = q3.querySelector("#c-total");
    const cTip = makeTooltip(q3);
    let cSeries = [];
    q3.querySelectorAll(".seg button").forEach(b => {
        b.addEventListener("click", () => App.set({ [b.dataset.key]: b.dataset.value }));
    });

    /** A round axis maximum above v, and the tick step: niceScale(47339) -> {max: 50000, step: 10000} */
    function niceScale(v) {
        if (!(v > 0)) return { max: 1, step: 0.25 };
        const rough = v * 1.12 / 5;   // about 5 ticks with ~10% head room for the data labels
        const p = Math.pow(10, Math.floor(Math.log10(rough)));
        const step = [1, 2, 2.5, 5, 10].map(m => m * p).find(s => s >= rough);
        return { max: Math.ceil(v * 1.12 / step) * step, step: step };
    }

    function renderChart(series, rows) {
        cSeries = series;
        // header: buttons and total of the picked levels
        q3.querySelectorAll(".seg button").forEach(b => {
            b.setAttribute("aria-pressed", String(App.state[b.dataset.key] === b.dataset.value));
        });
        const total = rows.filter(r => r.selected).reduce((a, r) => a + r.volume, 0);
        cTotal.textContent = (App.state.level === "ALL" ? "Total: " : "Selected: ") + App.formatVolume(total, 0) + " m³";

        const W = Math.max(200, cPlot.clientWidth), H = Math.max(120, cPlot.clientHeight);
        cSvg.setAttribute("viewBox", "0 0 " + W + " " + H);
        cSvg.setAttribute("width", W);
        cSvg.setAttribute("height", H);
        if (series.length === 0) {
            cSvg.innerHTML = `<text class="c-empty" x="${W / 2}" y="${H / 2}" text-anchor="middle">No levels in the chosen dates</text>`;
            return;
        }
        // layout: room for axes, legend at the top, month labels at the bottom (rotated when crowded)
        const n = series.length;
        const left = 58, right = 62, top = 26;
        const slot0 = (W - left - right) / n;
        const rotate = slot0 < Math.max.apply(null, series.map(m => textWidth(m.label, 11))) + 8;
        const bottom = rotate ? 44 : 22;
        const pw = W - left - right, ph = Math.max(40, H - top - bottom);
        const slot = pw / n, bw = Math.max(2, Math.min(56, slot * 0.62));
        const ys = niceScale(Math.max.apply(null, series.map(m => m.volume)));
        const yc = niceScale(series[n - 1].cumulative);
        const yL = v => top + ph - v / ys.max * ph;    // left axis (monthly)
        const yR = v => top + ph - v / yc.max * ph;    // right axis (cumulative)
        const xC = k => left + slot * (k + 0.5);       // centre of month k
        let s = "";

        // grid lines and both axes' tick labels
        for (let v = 0; v <= ys.max + 1e-9; v += ys.step) {
            s += `<line class="c-grid" x1="${left}" x2="${left + pw}" y1="${yL(v)}" y2="${yL(v)}"/>`;
            s += `<text class="c-tick" x="${left - 6}" y="${yL(v) + 4}" text-anchor="end">${compact(v)}</text>`;
        }
        for (let v = 0; v <= yc.max + 1e-9; v += yc.step) {
            s += `<text class="c-tick" x="${left + pw + 6}" y="${yR(v) + 4}">${compact(v)}</text>`;
        }
        s += `<text class="c-axis-title" transform="translate(14 ${top + ph / 2}) rotate(-90)" text-anchor="middle">Concrete (m³)</text>`;
        s += `<text class="c-axis-title" transform="translate(${W - 10} ${top + ph / 2}) rotate(90)" text-anchor="middle">Cum. concrete (m³)</text>`;
        s += `<line class="c-base" x1="${left}" x2="${left + pw}" y1="${top + ph}" y2="${top + ph}"/>`;

        // legend (top left of the plot)
        s += `<rect class="c-bar" x="${left}" y="6" width="12" height="12" rx="2"/>
              <text class="c-legend" x="${left + 17}" y="16">Concrete (m³)</text>
              <line class="c-line" x1="${left + 120}" x2="${left + 144}" y1="12" y2="12"/>
              <circle class="c-dot" cx="${left + 132}" cy="12" r="3"/>
              <text class="c-legend" x="${left + 150}" y="16">Cum. concrete (m³)</text>`;

        // monthly bars + compact data labels (no label under 1 m³; the tooltip has the exact value)
        let labels = "";   // drawn last so the line never hides them
        series.forEach((m, k) => {
            const y = yL(m.volume), h = top + ph - y;
            if (m.volume > 0) {
                s += `<rect class="c-bar" x="${xC(k) - bw / 2}" y="${y}" width="${bw}" height="${Math.max(h, 1)}"/>`;
                if (m.volume >= 1) labels += `<text class="c-label" x="${xC(k)}" y="${y - 4}" text-anchor="middle">${esc(compact(m.volume))}</text>`;
            }
            // month label on the x axis
            if (rotate) {
                s += `<text class="c-month" transform="translate(${xC(k) + 4} ${top + ph + 8}) rotate(-50)" text-anchor="end">${m.label}</text>`;
            } else {
                s += `<text class="c-month" x="${xC(k)}" y="${top + ph + 15}" text-anchor="middle">${m.label}</text>`;
            }
        });
        // cumulative line with dots
        s += `<polyline class="c-line" points="${series.map((m, k) => xC(k) + "," + yR(m.cumulative)).join(" ")}"/>`;
        series.forEach((m, k) => { s += `<circle class="c-dot" cx="${xC(k)}" cy="${yR(m.cumulative)}" r="2.5"/>`; });
        s += labels;
        // invisible hover areas, one per month, for the tooltip
        series.forEach((m, k) => {
            s += `<rect class="c-hit" data-k="${k}" x="${left + slot * k}" y="${top}" width="${slot}" height="${ph}"/>`;
        });
        cSvg.innerHTML = s;
    }
    // one set of listeners on the <svg> for all hover areas (nothing to clean up on redraw)
    cSvg.addEventListener("mousemove", ev => {
        const k = ev.target.getAttribute && ev.target.getAttribute("data-k");
        if (k === null || !cSeries[+k]) return cTip.hide();
        const m = cSeries[+k];
        cTip.show("<b>" + m.label + "</b><br>Concrete: " + App.formatVolume(m.volume, 2) + " m³" +
            "<br>Cumulative: " + App.formatVolume(m.cumulative, 2) + " m³", ev);
    });
    cSvg.addEventListener("mouseleave", () => cTip.hide());

    // =================================================================
    // SECTION 4: LEVEL TABLE  (#q4)
    // =================================================================
    const q4 = document.getElementById("q4");
    q4.innerHTML = `
        <div class="t-wrap">
            <table>
                <thead><tr>
                    <th>Building Levels</th><th>Start</th><th>Finish</th>
                    <th class="num">Duration (days)</th><th class="num">Conc. Vol. (m³)</th><th class="num">Cum. Conc. Vol. (m³)</th>
                </tr></thead>
                <tbody id="t-body"></tbody>
                <tfoot><tr id="t-total"></tr></tfoot>
            </table>
        </div>`;
    const tBody = q4.querySelector("#t-body"), tTotal = q4.querySelector("#t-total");
    tBody.addEventListener("click", ev => {
        const tr = ev.target.closest("tr[data-i]");
        if (tr) toggleLevel(+tr.dataset.i);
    });
    tBody.addEventListener("keydown", ev => {
        const tr = ev.target.closest("tr[data-i]");
        if (tr && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); toggleLevel(+tr.dataset.i); }
    });

    function renderTable(rows) {
        const picked = App.state.level, objLevel = selectedObjectLevel();
        const focusedIndex = document.activeElement && document.activeElement.closest &&
            document.activeElement.closest("#t-body tr") ? document.activeElement.dataset.i : null;
        let html = "";
        rows.forEach(r => {
            const empty = r.count === 0 || r.volume === 0;
            const cls = [r.selected ? "" : "dimmed", picked === r.index ? "picked" : "",
                objLevel === r.index ? "has-object" : "", empty ? "empty" : ""].join(" ").trim();
            const hint = r.count === 0 ? "No model elements on this level"
                : (r.volume === 0 ? "No concrete elements on this level with the current filters" : "Click to show only this level");
            html += `<tr data-i="${r.index}" tabindex="0" class="${cls}" title="${hint}">
                <td>${esc(r.level)}</td><td>${App.formatDate(r.start)}</td><td>${App.formatDate(r.finish)}</td>
                <td class="num">${r.duration}</td><td class="num">${App.formatVolume(r.volume, 0)}</td>
                <td class="num">${App.formatVolume(r.cumulative, 2)}</td></tr>`;
        });
        if (rows.length === 0) html = `<tr><td colspan="6" class="t-empty">No levels in the chosen dates</td></tr>`;
        tBody.innerHTML = html;
        if (focusedIndex !== null) {   // keep keyboard focus on the same row after a redraw
            const again = tBody.querySelector(`tr[data-i="${focusedIndex}"]`);
            if (again) again.focus();
        }
        // Total row: duration = overall span (not a sum), volume = sum of the rows, cumulative = last cumulative
        const total = rows.reduce((a, r) => a + r.volume, 0);
        const span = rows.length ? Math.round((Math.max.apply(null, rows.map(r => r.finish.getTime())) -
            Math.min.apply(null, rows.map(r => r.start.getTime()))) / DAY) : 0;
        tTotal.innerHTML = `<td>Total</td><td></td><td></td>
            <td class="num" title="Overall span from the first start to the last finish (not a sum of the durations)">${rows.length ? span : ""}</td>
            <td class="num">${App.formatVolume(total, 0)}</td>
            <td class="num">${rows.length ? App.formatVolume(rows[rows.length - 1].cumulative, 2) : "0.00"}</td>`;
    }

    // =================================================================
    // SECTION 5: redraw on state changes and on resize
    // =================================================================
    function renderAll() {
        const rows = App.levelRows();
        renderDateBar();
        renderGantt(rows);
        renderChart(App.monthlySeries(), rows);
        renderTable(rows);
    }
    const KEYS = ["level", "category", "dateFrom", "dateTo", "volumeMode", "concreteRule", "selectedId"];
    App.on((state, changed) => {
        if (!changed.some(k => KEYS.includes(k))) return;
        if (changed.length === 1 && changed[0] === "selectedId") {   // only the soft mark changes
            const rows = App.levelRows();
            renderGantt(rows);
            renderTable(rows);
            return;
        }
        renderAll();
    });
    // re-layout when a panel changes size (window resize, grid change)
    let resizeFrame = 0;
    const ro = new ResizeObserver(() => {
        cancelAnimationFrame(resizeFrame);
        resizeFrame = requestAnimationFrame(() => {
            layoutGanttAxis();
            renderGantt(App.levelRows());
            renderChart(App.monthlySeries(), App.levelRows());
        });
    });
    ro.observe(cPlot);
    ro.observe(gAxis);

    layoutGanttAxis();
    renderAll();
};

/* =====================================================================
   Part 4 of 4: START-UP
   ===================================================================== */
try {
    await App.loadData();
    App.initCharts();            // Part 3: date range, Gantt, concrete chart, table
    await App.initViewer();      // Part 2: Cesium model, legend, level filter, info box
    document.body.classList.add("app-ready");
} catch (error) {
    console.error(error);
    const box = document.getElementById("app-error");
    if (box) { box.textContent = "The page could not start: " + error.message; box.hidden = false; }
}
