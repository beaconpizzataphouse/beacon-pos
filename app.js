/* ================================================================
   BEACON POS — front counter order screen
   ----------------------------------------------------------------
   DEMO ONLY. Orders are saved to this iPad's localStorage and do
   NOT reach the kitchen. Payment stays in Square — this screen
   takes the order only; there is no payment flow here.

   Menu data comes from menu.js, generated from the Square Item
   Library export (see generate_menu.py). Prices are exact Square
   prices. Modifier data (toppings, wing flavors) comes from
   modifiers.js, generated from modifiers.json, which was read from
   the Square Dashboard's modifier lists (see generate_modifiers.py).
   Pizza, wing, sandwich, and pasta items walk a step-by-step
   modifier flow (one question per window); other items add
   straight to the order.

   Money is handled in integer cents everywhere to avoid float
   rounding. Tax is 6% (Square's Sales Tax rate in the export).

   Reports are locked behind a 4-digit code (Vince's rule:
   employees must not see the sales numbers). The code lives
   ONLY in this iPad's localStorage — it is never in the source
   (this repo is public) and never in any file. See the
   "reports PIN lock" section below and the README.

   TO WIRE UP SQUARE LATER: replace sendOrder()'s localStorage
   save with a Square Orders API create-order call, and have the
   kitchen display (beacon-kds) read the same orders. The order
   shape below already matches what the KDS expects:
     { number, type: "dine-in"|"pickup", name,
       items: [{ name, size, qty, priceCents, notes, detail,
                 mods: [{ name, priceCents }] }],
       subtotalCents, taxCents, totalCents, placedAt, status }
   ================================================================ */
(function () {
  "use strict";

  var MENU = (typeof window !== "undefined" && window.BEACON_MENU) || null;
  var MODS = (typeof window !== "undefined" && window.BEACON_MODIFIERS) || null;
  var TAX_RATE = MENU ? MENU.taxRate : 0.06;
  /* Cash discount (Vince, Dec 3 2026): menu prices are the CARD price
     (Square catalog + 3%). A cash customer gets 3% back off the
     subtotal, so cash pays the catalog price. This is a discount, not
     a surcharge — it only lowers the price, never raises it, and it
     applies only when the customer pays cash. */
  var CASH_DISCOUNT_RATE = 0.03;

  var ORDERS_KEY = "beacon-pos-orders-v1";
  var COUNTER_KEY = "beacon-pos-counter-v1";
  /* The Reports code lives here and ONLY here — localStorage on
     this iPad, never in the source (this repo is public). */
  var REPORTS_PIN_KEY = "beacon-pos-reports-pin-v1";
  var FIRST_ORDER_NUMBER = 101;

  /* ---------------- employees ----------------
     Who took the order. The four people who ring up customers are
     Bernie, Vince, Chris, Ebey — that is the whole login list
     (Vince, Dec 4 2026). The nightly-count crew (Alacia, Layla,
     Ayva, Hailey, Kaitlyne) do counts, not the till, so they are
     NOT on this list.
     LOGIN IS PIN-ONLY (Vince: "just have them put in a four-digit
     code... It knows it's them"). There is no name picker: the POS
     shows the PIN pad, the employee types their unique 4-digit
     code, and the code itself identifies who they are.
     NO CODES IN THIS REPO. Vince sets the four codes ON THE POS,
     in the manager setup (first run, or "Manager setup" on the
     login pad). The code->name map lives ONLY in this iPad's
     localStorage (EMPLOYEE_CODES_KEY) — the same pattern as the
     Reports PIN: never in the source (this repo is public), never
     in any file. If no codes are set yet, the setup opens on load
     and nobody can log in until Vince sets them. The codes are an
     identity check (who took the order), NOT security — the money
     lock is the Reports PIN, which stays in this iPad's
     localStorage only under its own key.
     AUTO-LOGOUT: after EMPLOYEE_IDLE_TIMEOUT_MS with no activity
     (no taps), the employee is logged out automatically, so the
     next person must enter their code. Any tap resets the timer.
     It NEVER logs out mid-order: while a cart is being built the
     timer does not run, and the idle logout refuses to fire with
     a non-empty cart — the logout happens once the order is sent
     or the cart is cleared. The cart is never cleared by a logout.
     The logged-in name rides on every order — the saved order,
     the cloud backup, the receipt, the kitchen / bar tickets, the
     KDS ticket, and the Reports "by employee" breakdown — until
     the chip is tapped to switch or the idle timer logs them out.
     The PIN check is local and works fully offline. */
  var EMPLOYEE_NAMES = ["Bernie", "Vince", "Chris", "Ebey"];
  var EMPLOYEE_CODES_KEY = "beacon-pos-employee-codes-v1";
  var EMPLOYEE_KEY = "beacon-pos-employee-v1"; // logged-in name only, never a code
  /* Auto-logout after 2 minutes of no activity. Change this one
     number to change the timeout (milliseconds). */
  var EMPLOYEE_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
  var employeeIdleTimer = null;

  var SIZE_LABELS = { "12": "12\u2033", "16": "16\u2033", "18": "18\u2033", "gf": "GF 10\u2033" };
  var SIZE_ORDER = ["12", "16", "18", "gf"];
  /* topping sets are keyed by inch size; GF 10" uses the 10" sets */
  var TOPPING_SIZE = { "12": "12", "16": "16", "18": "18", "gf": "10" };
  var BYO_NAME = "Build Your Own";
  var HALF_HALF_FLAVOR = "1/2 &1/2"; /* raw Square name; displayed "1/2 & 1/2" */

  /* CUSTOM soup add-ons — OURS, not from Square. Square's modifier
     data has no sour cream in any set, so Vince asked for it as a
     $0.50 button anyway (Nov 22 2026). Dec 4 2026 he cut the soup
     step down to just these four: Onions, Cheddar, Mozzarella/
     Provolone (ONE blend option, not two), Sour Cream. This
     constant is the only place they live: it is NOT in
     modifiers.json / modifiers.js, so a re-pull from Square can
     never wipe it. Shape matches modOptions: { name, display,
     priceCents }. Prices are card prices (catalog + 3%). */
  var SOUP_EXTRAS = [
    { name: "Onions", display: "Onions", priceCents: 62 },
    { name: "Cheddar", display: "Cheddar", priceCents: 52 },
    { name: "Mozzarella/Provolone", display: "Mozzarella/Provolone", priceCents: 52 },
    { name: "Sour Cream", display: "Sour Cream", priceCents: 52 }
  ];

  /* Soup-specific FREE sides (Vince, Dec 4 2026): Cornbread with
     the Smoked Brisket Chili, Oyster Crackers with the Clam
     Chowder — $0, offered only on that soup, never the other one.
     Keyed by the soup's exact menu name. Like SOUP_EXTRAS, ours
     not Square's, and never in modifiers.json / modifiers.js. */
  var SOUP_SIDES = {
    "Smoked Brisket Chili": { name: "Cornbread", display: "Cornbread", priceCents: 0 },
    "Clam Chowder": { name: "Oyster Crackers", display: "Oyster Crackers", priceCents: 0 }
  };

  /* All add-ons offered on one soup. Clam Chowder is crackers only
     (Vince, Dec 4 2026 — no Onions/Cheddar/Mozzarella/Provolone/
     Sour Cream on chowder, just Oyster Crackers). Any other soup
     gets the four base extras plus its free side (if it has one). */
  function soupOptionsFor(name) {
    if (name === "Clam Chowder") return [SOUP_SIDES["Clam Chowder"]];
    var opts = SOUP_EXTRAS.slice();
    if (SOUP_SIDES[name]) opts.push(SOUP_SIDES[name]);
    return opts;
  }

  var state = {
    tab: "pizzas",
    view: "order",          // "order" | "orders" | "reports"
    drinkGroup: null,       // Drinks tab filter: null = all groups, else a group index
    cart: [],               // { key, name, size, priceCents, qty, notes, category, detail, mods }
    orderType: "dine-in",
    payMethod: "card",      // "card" | "cash" — cash gets the 3% discount
    tableName: "",
    pendingPizza: null,     // pizza awaiting a size choice
    flow: null,             // active modifier flow, see startPizzaFlow/startWingFlow/startSandwichFlow/startPastaFlow/startSoupFlow
    editingKey: null,       // cart-line key being edited; null = the flow adds a fresh line
    lastOrder: null,
    report: { period: "today", itemsMode: "gross", catsMode: "gross", empsMode: "gross" },
    reportsUnlocked: false,  // in-memory only; leaving Reports (or reloading) locks it again
    pin: null,               // active PIN pad session, see openPinPad
    employee: null,          // logged-in employee name (null = nobody logged in)
    employeeIdleArmed: false // true while the auto-logout timer is running
  };

  /* ---------------- storage (safe when unavailable) ---------------- */
  function lsGet(k) {
    try { return (typeof localStorage !== "undefined") ? localStorage.getItem(k) : null; }
    catch (e) { return null; }
  }
  function lsSet(k, v) {
    try { if (typeof localStorage !== "undefined") localStorage.setItem(k, v); }
    catch (e) { /* demo: ignore */ }
  }
  function lsRemove(k) {
    try { if (typeof localStorage !== "undefined") localStorage.removeItem(k); }
    catch (e) { /* demo: ignore */ }
  }

  /* ---------------- money ---------------- */
  function toCents(dollars) { return Math.round(dollars * 100); }
  function fmt(cents) { return "$" + (cents / 100).toFixed(2); }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* ---------------- menu lookups ---------------- */
  function categoryById(id) {
    if (!MENU) return null;
    for (var i = 0; i < MENU.categories.length; i++) {
      if (MENU.categories[i].id === id) return MENU.categories[i];
    }
    return null;
  }

  function pizzaByName(name) {
    var cat = categoryById("pizzas");
    if (!cat) return null;
    for (var i = 0; i < cat.items.length; i++) {
      if (cat.items[i].name === name) return cat.items[i];
    }
    return null;
  }

  /* ---------------- modifiers ---------------- */
  /* What the screen shows for a Square option name. Square has a
     few spelling quirks ("Green Oniond", "Classic Pepperonii");
     modifiers.js carries the fix map. Unknown names pass through. */
  function displayName(raw) {
    if (MODS && MODS.displayNameFixes && MODS.displayNameFixes[raw]) {
      return MODS.displayNameFixes[raw];
    }
    return raw;
  }

  /* Raw [name, priceDollars] pairs for a modifier set key. */
  function modSet(key) {
    if (!MODS || !MODS.sets) return [];
    return MODS.sets[key] || [];
  }

  /* Options as { name (raw), display, priceCents }. A null price in
     Square (blank field) counts as $0.00. */
  function modOptions(key) {
    return modSet(key).map(function (o) {
      return { name: o[0], display: displayName(o[0]),
               priceCents: toCents(o[1] == null ? 0 : o[1]) };
    });
  }

  function modPrice(key, rawName) {
    var opts = modSet(key);
    for (var i = 0; i < opts.length; i++) {
      if (opts[i][0] === rawName) return toCents(opts[i][1] == null ? 0 : opts[i][1]);
    }
    return 0;
  }

  /* Price of a custom soup extra by name (see SOUP_EXTRAS and
     SOUP_SIDES above). Unknown names price at $0 — extras never
     come from Square. */
  function soupExtraPrice(name) {
    for (var i = 0; i < SOUP_EXTRAS.length; i++) {
      if (SOUP_EXTRAS[i].name === name) return SOUP_EXTRAS[i].priceCents;
    }
    var keys = Object.keys(SOUP_SIDES);
    for (var j = 0; j < keys.length; j++) {
      if (SOUP_SIDES[keys[j]].name === name) return SOUP_SIDES[keys[j]].priceCents;
    }
    return 0;
  }

  /* Topping set for a pizza size + coverage: whole_12, left_16, ... */
  function toppingSetKey(sizeKey, coverage) {
    var sz = TOPPING_SIZE[sizeKey] || "12";
    if (coverage === "left") return "left_" + sz;
    if (coverage === "right") return "right_" + sz;
    return "whole_" + sz;
  }

  /* Half-pizza sets list 29 toppings first, then the 13 specialty-
     pizza halves. Split them so the picker can show two sections. */
  function splitHalfSet(options) {
    var nSpecialty = 13;
    var cut = Math.max(0, options.length - nSpecialty);
    return { toppings: options.slice(0, cut), specialty: options.slice(cut) };
  }

  function otherSide(side) { return side === "left" ? "right" : "left"; }

  /* The pick state for the topping picker currently on screen. Half
     flows (any pizza) keep one pick set per side so Back keeps each
     half's toppings; whole-pizza flows use the flow's own
     picked/pickedOrder. Both shapes have picked + pickedOrder. */
  function flowPicks(f) {
    if (f.kind === "pizza" && f.side) return f.picksBySide[f.side];
    return f;
  }

  /* ---------------- cart ---------------- */
  /* Cart-line keys go into data-* attributes in the cart HTML, so
     the separator must survive an HTML round-trip. \u0000 does NOT:
     the HTML parser replaces NUL in attribute values with U+FFFD,
     so getAttribute returned a key that never matched — Remove,
     qty +/-, and notes silently did nothing in the browser (the
     node tests never caught it because they call the functions
     directly, bypassing the DOM). \u001F (unit separator) survives
     parsing and can never be typed on the iPad keyboard. */
  var KEY_SEP = "\u001F";
  function lineKey(name, size, detail, notes) {
    return name + KEY_SEP + (size || "") + KEY_SEP + (detail || "") + KEY_SEP + (notes || "");
  }

  function addToCart(name, size, priceCents, category, detail, mods, flow) {
    var key = lineKey(name, size, detail || "", "");
    for (var i = 0; i < state.cart.length; i++) {
      if (state.cart[i].key === key) {
        state.cart[i].qty += 1;
        /* Cart changed: re-evaluate the auto-logout timer (a
           non-empty cart stops it). */
        noteEmployeeActivity();
        return state.cart[i];
      }
    }
    var line = { key: key, name: name, size: size || "", priceCents: priceCents,
                 qty: 1, notes: "", category: category || "",
                 detail: detail || "", mods: mods || [],
                 /* flow payload (see flowPayload): only lines built by a
                    modifier flow carry one, and only those are editable
                    by tapping the line. Plain grid items have none. */
                 flow: flow || null };
    state.cart.push(line);
    noteEmployeeActivity();
    return line;
  }

  function addPizza(pizzaName, sizeKey) {
    var pizza = pizzaByName(pizzaName);
    if (!pizza) return null;
    var price = pizza.sizes[sizeKey];
    if (price == null) return null;
    return addToCart(pizzaName, SIZE_LABELS[sizeKey] || sizeKey, toCents(price), "pizza");
  }

  /* Sauces on the side. Pizzas use pizza_sauce_side (Ranch, Blue
     Cheese, BBQ, Buffalo); wings use wing_sauce_side (those four
     plus Carolina and Louisiana). sauceQtys: [[raw sauce name,
     qty], ...] in tap order. $0.50 each in OUR data ($0.15 in
     Square; Vince, Nov 22 2026); a qty above 1 shows as
     "Ranch ×3". Returns { mods, parts } where parts are the
     detail strings ("+ Ranch ×3"). */
  function sauceMods(sauceQtys, setKey) {
    var mods = [];
    var parts = (sauceQtys || []).map(function (sq) {
      var qty = sq[1] || 1;
      mods.push({ name: displayName(sq[0]),
                  priceCents: modPrice(setKey || "wing_sauce_side", sq[0]) * qty });
      return "+ " + displayName(sq[0]) + (qty > 1 ? " \u00d7" + qty : "");
    });
    return { mods: mods, parts: parts };
  }

  /* Build a pizza cart line from a finished modifier flow.
     pickedNames: raw Square option names, in the order tapped.
     coverage: "whole" | "left" | "right". sauceQtys: [[raw
     wing_sauce_side name, qty], ...] — sauces on the side, $0.50
     each, shown after the topping detail (" · + Ranch ×2"). */
  function buildPizzaLine(pizzaName, sizeKey, coverage, pickedNames, sauceQtys) {
    var pizza = pizzaByName(pizzaName);
    if (!pizza) return null;
    var price = pizza.sizes[sizeKey];
    if (price == null) return null;
    var isBYO = pizzaName === BYO_NAME;
    var setKey = toppingSetKey(sizeKey, coverage);
    var topMods = pickedNames.map(function (n) {
      return { name: displayName(n), priceCents: modPrice(setKey, n) };
    });
    var s = sauceMods(sauceQtys, "pizza_sauce_side");
    var mods = topMods.concat(s.mods);
    var priceCents = toCents(price);
    for (var i = 0; i < mods.length; i++) priceCents += mods[i].priceCents;
    var detail = "";
    var names = topMods.map(function (m) { return m.name; }).join(", ");
    if (isBYO) {
      if (coverage === "left" || coverage === "right") {
        var side = coverage === "left" ? "Left" : "Right";
        detail = side + ": " + (names || "cheese only");
      } else {
        /* Whole pizza: label the toppings Whole: so the kitchen
           can tell them apart from Left/Right picks. */
        detail = names ? "Whole: " + names : ""; /* plain cheese BYO has no detail */
      }
    } else {
      detail = names ? "Whole: " + names : "";
    }
    if (s.parts.length) {
      detail = detail ? detail + " \u00b7 " + s.parts.join(", ") : s.parts.join(", ");
    }
    return { name: pizzaName, size: SIZE_LABELS[sizeKey] || sizeKey,
             priceCents: priceCents, detail: detail, mods: mods, category: "pizza" };
  }

  /* Build a half-and-half line from both halves' picks.
     leftPicks / rightPicks: raw Square option names, in tap order.
     Each side is priced from its own half set. Detail always reads
     Left first, then Right. For Build Your Own a side with no picks
     reads "cheese only"; for a specialty pizza only halves with
     picks are shown (the base pizza already covers a plain half),
     so a specialty with no picks on either half has no detail.
     sauceQtys: sauces on the side, $0.50 each, shown after the
     half detail (" · + Ranch ×2"). */
  function buildHalfHalfLine(pizzaName, sizeKey, leftPicks, rightPicks, sauceQtys) {
    var pizza = pizzaByName(pizzaName);
    if (!pizza) return null;
    var price = pizza.sizes[sizeKey];
    if (price == null) return null;
    var isBYO = pizzaName === BYO_NAME;
    function sideMods(side, picks) {
      var setKey = toppingSetKey(sizeKey, side);
      return (picks || []).map(function (n) {
        return { name: displayName(n), priceCents: modPrice(setKey, n) };
      });
    }
    function sideNames(ms) {
      return ms.map(function (m) { return m.name; }).join(", ");
    }
    function sideDetail(ms) {
      return sideNames(ms) || "cheese only";
    }
    var leftMods = sideMods("left", leftPicks);
    var rightMods = sideMods("right", rightPicks);
    var s = sauceMods(sauceQtys, "pizza_sauce_side");
    var mods = leftMods.concat(rightMods, s.mods);
    var priceCents = toCents(price);
    for (var i = 0; i < mods.length; i++) priceCents += mods[i].priceCents;
    var detail;
    if (isBYO) {
      detail = "Left: " + sideDetail(leftMods) + "; Right: " + sideDetail(rightMods);
    } else {
      var parts = [];
      if (leftMods.length) parts.push("Left: " + sideNames(leftMods));
      if (rightMods.length) parts.push("Right: " + sideNames(rightMods));
      detail = parts.join("; ");
    }
    if (s.parts.length) {
      detail = detail ? detail + " \u00b7 " + s.parts.join(", ") : s.parts.join(", ");
    }
    return { name: pizzaName, size: SIZE_LABELS[sizeKey] || sizeKey,
             priceCents: priceCents, detail: detail,
             mods: mods, category: "pizza" };
  }

  /* Build a wings cart line from a finished modifier flow.
     flavor: raw wing_flavors name; halves: raw half_half_wings names
     (only when flavor is 1/2 & 1/2); celery: "Celery"|"No Celery";
     flats: "none"|"All Flats"|"All Drums"; sauceQtys: [[raw
     wing_sauce_side name, qty], ...] in tap order — see sauceMods
     for the $0.50 pricing and the "Ranch ×3" detail. */
  function buildWingLine(name, priceCents, flavor, halves, celery, flats, dryRub, sauceQtys) {
    var mods = [];
    var parts = [];
    if (flavor === HALF_HALF_FLAVOR) {
      parts.push(halves.map(displayName).join(", "));
    } else {
      parts.push(displayName(flavor));
    }
    parts.push(displayName(celery));
    if (flats === "All Flats") {
      mods.push({ name: "All Flats", priceCents: modPrice("flats_drums", "All Flats") });
      parts.push("All Flats");
    } else if (flats === "All Drums") {
      parts.push("All Drums");
    }
    if (dryRub) parts.push("Spicy dry rub");
    var s = sauceMods(sauceQtys, "wing_sauce_side");
    mods = mods.concat(s.mods);
    if (s.parts.length) parts.push(s.parts.join(", "));
    var total = priceCents;
    for (var i = 0; i < mods.length; i++) total += mods[i].priceCents;
    return { name: name, size: "", priceCents: total,
             detail: parts.join(" \u00b7 "), mods: mods, category: "wings" };
  }

  /* Build a sandwich cart line from a finished modifier flow.
     cheeseNames / veggieNames / meatNames / condimentNames: raw
     Square option names, in tap order, priced from the cheese /
     veggie_addons / meats / condiments sets. Condiments are $0, so
     they add no cost but still show in the detail. Nothing picked
     on a step = no change on that step; a sandwich with nothing
     picked anywhere is the plain sandwich. Square's data has no
     "No ..." removal option, so removals stay in the Notes field.
     (Condiments used to stay in Notes too; they have their own set
     now — Mayo, Mustard, Ketchup, Spicy Mustard, free.)
     bread: "No Bread" for a Meatball Sub ordered without bread
     (Vince, Dec 4 2026) — a $0 mod shown first in the detail
     ("+ No Bread, ..."); "With Bread" or null (skipped / other
     sandwiches) adds no note and no cost. */
  function buildSandwichLine(name, priceCents, cheeseNames, veggieNames, meatNames, condimentNames, bread) {
    var mods = [];
    function addMods(setKey, names) {
      (names || []).forEach(function (n) {
        mods.push({ name: displayName(n), priceCents: modPrice(setKey, n) });
      });
    }
    addMods("cheese", cheeseNames);
    addMods("veggie_addons", veggieNames);
    addMods("meats", meatNames);
    addMods("condiments", condimentNames);
    /* "No Bread" leads the ticket so the kitchen sees it first. */
    if (bread === "No Bread") mods.unshift({ name: "No Bread", priceCents: 0 });
    var total = priceCents;
    for (var i = 0; i < mods.length; i++) total += mods[i].priceCents;
    /* The ticket reads "sandwich is dry" for the Dry condiment
       (Vince, Dec 3 2026) — the button and the stored mod name
       stay "Dry", only the detail wording changes. */
    var detail = mods.length
      ? "+ " + mods.map(function (m) { return m.name === "Dry" ? "sandwich is dry" : m.name; }).join(", ") : "";
    return { name: name, size: "", priceCents: total,
             detail: detail, mods: mods, category: "sandwiches" };
  }

  /* Build a pasta cart line from a finished modifier flow.
     sauce / noodle: raw pasta_sauce / pasta_noodle names, or null
     when the step was skipped (kept as it comes). addinNames: raw
     pasta_addins names, in tap order. Sauce and noodle are $0
     choices (except Pink Sauce, +$1.00), so they show in the detail
     only; add-ins are priced and recorded as mods. */
  function buildPastaLine(name, priceCents, sauce, noodle, addinNames) {
    var mods = [];
    var parts = [];
    if (sauce) {
      var saucePrice = modPrice("pasta_sauce", sauce);
      if (saucePrice > 0) mods.push({ name: displayName(sauce), priceCents: saucePrice });
      parts.push(displayName(sauce));
    }
    if (noodle) parts.push(displayName(noodle));
    var addins = (addinNames || []).map(function (n) {
      mods.push({ name: displayName(n), priceCents: modPrice("pasta_addins", n) });
      return displayName(n);
    });
    if (addins.length) parts.push("+ " + addins.join(", "));
    var total = priceCents;
    for (var i = 0; i < mods.length; i++) total += mods[i].priceCents;
    return { name: name, size: "", priceCents: total,
             detail: parts.join(" \u00b7 "), mods: mods, category: "pasta" };
  }

  /* Build a soup cart line from a finished add-ons flow.
     extraNames: names from our custom SOUP_EXTRAS constant plus
     that soup's free side from SOUP_SIDES (Cornbread on chili,
     Oyster Crackers on chowder), in tap order, priced by
     soupExtraPrice. The soup step offers ONLY that list
     (Dec 4 2026) — no cheese/veggie sections. Nothing
     picked = plain soup. */
  function buildSoupLine(name, priceCents, extraNames) {
    var mods = [];
    (extraNames || []).forEach(function (n) {
      mods.push({ name: n, priceCents: soupExtraPrice(n) });
    });
    var total = priceCents;
    for (var i = 0; i < mods.length; i++) total += mods[i].priceCents;
    var detail = mods.length
      ? "+ " + mods.map(function (m) { return m.name; }).join(", ") : "";
    return { name: name, size: "", priceCents: total,
             detail: detail, mods: mods, category: "soups" };
  }

  function findLine(key) {
    for (var i = 0; i < state.cart.length; i++) {
      if (state.cart[i].key === key) return state.cart[i];
    }
    return null;
  }

  function changeQty(key, delta) {
    var line = findLine(key);
    if (!line) return;
    line.qty += delta;
    if (line.qty <= 0) removeLine(key);
    noteEmployeeActivity();
  }

  function removeLine(key) {
    for (var i = 0; i < state.cart.length; i++) {
      if (state.cart[i].key === key) {
        state.cart.splice(i, 1);
        noteEmployeeActivity();
        return;
      }
    }
  }

  function setLineNotes(key, notes) {
    var line = findLine(key);
    if (!line) return;
    line.notes = notes;
    line.key = lineKey(line.name, line.size, line.detail, notes);
  }

  function clearCart() {
    state.cart = [];
    noteEmployeeActivity();
  }

  function cartTotals() {
    var subtotal = 0;
    for (var i = 0; i < state.cart.length; i++) {
      subtotal += state.cart[i].priceCents * state.cart[i].qty;
    }
    /* Cash discount: 3% off the subtotal, before tax. Card pays the
       menu price as-is. Tax is charged on the amount actually paid. */
    var discount = state.payMethod === "cash"
      ? Math.round(subtotal * CASH_DISCOUNT_RATE) : 0;
    var taxable = subtotal - discount;
    var tax = Math.round(taxable * TAX_RATE);
    return { subtotalCents: subtotal, discountCents: discount,
             taxCents: tax, totalCents: taxable + tax };
  }

  /* ---------------- orders (localStorage) ---------------- */
  function loadOrders() {
    try {
      var raw = lsGet(ORDERS_KEY);
      var list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }
  function saveOrders(list) { lsSet(ORDERS_KEY, JSON.stringify(list)); }

  function nextOrderNumber() {
    var n = parseInt(lsGet(COUNTER_KEY) || "", 10);
    if (isNaN(n) || n < FIRST_ORDER_NUMBER) n = FIRST_ORDER_NUMBER;
    lsSet(COUNTER_KEY, String(n + 1));
    return n;
  }

  function sendOrder() {
    if (state.cart.length === 0) return null;
    var totals = cartTotals();
    var order = {
      number: nextOrderNumber(),
      type: state.orderType,
      name: state.tableName.trim(),
      employee: state.employee || "",
      items: state.cart.map(function (l) {
        return { name: l.name, size: l.size, qty: l.qty,
                 priceCents: l.priceCents, notes: l.notes,
                 detail: l.detail || "", mods: l.mods || [] };
      }),
      subtotalCents: totals.subtotalCents,
      discountCents: totals.discountCents,
      payMethod: state.payMethod,
      taxCents: totals.taxCents,
      totalCents: totals.totalCents,
      placedAt: Date.now(),
      status: "Sent"
    };
    var list = loadOrders();
    list.push(order);
    saveOrders(list);
    /* Cloud backup: POST the order to the Worker so it reaches the
       Beacon KDS and is stored off this iPad. Fire-and-forget —
       the local save above is the record; a failed POST is queued
       and retried on the next send. The payload is built from the
       cart (still intact here) because the saved order's items
       carry no category and the KDS needs one per item. */
    var backup = backupPayload(order, state.cart);
    postBackup(backup).then(function (ok) {
      if (!ok) queuePendingBackup(backup);
    });
    flushPendingBackup();
    state.lastOrder = order;
    clearCart();
    state.tableName = "";
    state.payMethod = "card";   // next order starts on Card again
    return order;
  }

  function isToday(ts) {
    var d = new Date(ts), now = new Date();
    return d.getFullYear() === now.getFullYear() &&
           d.getMonth() === now.getMonth() &&
           d.getDate() === now.getDate();
  }

  function todaysOrders() {
    return loadOrders().filter(function (o) { return isToday(o.placedAt); });
  }

  /* Delete a saved order by number (Orders view). Saved orders are
     real customer orders, so the UI asks once ("Remove this order?")
     before calling this. Removing a number that isn't there is a
     no-op. */
  function removeOrder(number) {
    var list = loadOrders().filter(function (o) { return o.number !== number; });
    saveOrders(list);
  }

  /* ---------------- cloud backup (POS -> Worker -> Beacon KDS) ----
     Every sent order is also POSTed to the Cloudflare Worker
     (POST /pos-order), which stores it in KV. The Beacon KDS polls
     the Worker and shows the order on the kitchen screens, and the
     KV copy is the off-iPad backup of all transactions (the
     Reports view already counts items/sizes from localStorage).
     Fire-and-forget: the local save is the record, the POST must
     never delay "Sent" or break sending when offline. A failed
     POST is kept in a pending list and retried on the next
     sendOrder. No Square call is made here — payment stays in
     Square at the counter. */
  var WORKER_URL = "https://beacon-order-api.beaconpizzataphouse.workers.dev";
  var BACKUP_PENDING_KEY = "beacon-pos-backup-pending-v1";

  /* Category names the KDS understands. Its station filter only
     treats the singular "pizza" as a pizza, and its map passes
     unknown categories through — so the backup copy normalizes
     the POS menu ids ("pizzas", "sandwiches", "soups", "apps")
     to the KDS set. The local order is untouched. */
  var KDS_CATEGORY = { pizzas: "pizza", sandwiches: "sandwich", soups: "soup", apps: "side", desserts: "dessert", drinks: "drink" };
  function kdsCategory(cat) { return KDS_CATEGORY[cat] || cat || ""; }

  /* Build the backup payload for one saved POS order. Same order,
     plus the fields the Worker/KDS need: a globally-unique
     orderId, createdAt (ISO), customerName, and each item's
     category (the saved order's items carry none, so the payload
     is built from the cart lines). The localStorage order is NOT
     changed. */
  function backupPayload(order, cartLines) {
    return {
      orderId: "pos-" + order.number + "-" + order.placedAt,
      number: order.number,
      type: order.type,
      name: order.name,
      customerName: order.name || "Counter order",
      employee: order.employee || "",
      items: (cartLines || []).map(function (l) {
        return { name: l.name, size: l.size, qty: l.qty,
                 priceCents: l.priceCents, notes: l.notes,
                 detail: l.detail || "", mods: l.mods || [],
                 category: kdsCategory(l.category) };
      }),
      subtotalCents: order.subtotalCents,
      discountCents: order.discountCents,
      payMethod: order.payMethod,
      taxCents: order.taxCents,
      totalCents: order.totalCents,
      placedAt: order.placedAt,
      createdAt: new Date(order.placedAt).toISOString(),
      source: "pos"
    };
  }

  function loadPendingBackup() {
    try {
      var raw = lsGet(BACKUP_PENDING_KEY);
      var list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }
  function savePendingBackup(list) { lsSet(BACKUP_PENDING_KEY, JSON.stringify(list)); }

  /* POST one backup payload. Resolves true on a 2xx {ok:true},
     false otherwise (including no fetch / offline). Never throws. */
  function postBackup(payload) {
    if (typeof fetch !== "function") return Promise.resolve(false);
    var p;
    try {
      p = fetch(WORKER_URL + "/pos-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
    } catch (e) { return Promise.resolve(false); }
    return Promise.resolve(p).then(function (res) {
      if (!res || !res.ok) return false;
      return res.json().then(function (d) { return !!(d && d.ok); })
        .catch(function () { return false; });
    }).catch(function () { return false; });
  }

  /* Queue a payload for later retry (dedup by orderId). The
     read-modify-write here is synchronous, so it is atomic. */
  function queuePendingBackup(payload) {
    var pending = loadPendingBackup();
    if (!pending.some(function (p) { return p && p.orderId === payload.orderId; })) {
      pending.push(payload);
      savePendingBackup(pending);
    }
    return pending.length;
  }

  /* Retry every pending backup payload, in order. The final save
     merges with whatever is stored now (minus the ones this flush
     sent), so a payload queued by a concurrent sendOrder is never
     wiped by this flush's save. Never throws. Resolves to the
     number of orders this flush sent. */
  function flushPendingBackup() {
    var pending = loadPendingBackup();
    if (!pending.length) return Promise.resolve(0);
    var sentIds = {};
    var chain = Promise.resolve();
    pending.forEach(function (payload) {
      chain = chain.then(function () {
        return postBackup(payload).then(function (ok) {
          if (ok) sentIds[payload.orderId] = true;
        });
      });
    });
    return chain.then(function () {
      var stored = loadPendingBackup();
      var keep = stored.filter(function (p) { return p && !sentIds[p.orderId]; });
      savePendingBackup(keep);
      return Object.keys(sentIds).length;
    }).catch(function () { return 0; });
  }

  /* ---------------- reports ----------------
     Reports read the same saved orders as the Orders view — orders
     taken on THIS iPad only. No payment data exists here (payment
     stays in Square), so there is no card/cash split and no fees;
     that comes with the Square link-up. Gross is the sum of item
     prices (before tax), like Square's Gross Sales; modifier
     prices are already folded into each line's priceCents, so they
     count toward the item's gross. There is no "vs last week"
     comparison yet — that waits until there is history to compare. */
  function startOfDay(ts) {
    var d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  /* Midnight n calendar days ago (calendar math, not 24-hour
     chunks, so a daylight-saving change doesn't shift the
     boundary). */
  function dayStartDaysAgo(n) {
    var d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - n);
    return d.getTime();
  }

  function reportOrders(period) {
    var all = loadOrders();
    if (period === "week") {
      var weekStart = dayStartDaysAgo(6);
      return all.filter(function (o) { return o.placedAt >= weekStart; });
    }
    return all.filter(function (o) { return isToday(o.placedAt); });
  }

  /* Gross of one saved order, from its items (before tax). */
  function orderGross(o) {
    var g = 0;
    (o.items || []).forEach(function (it) { g += it.priceCents * it.qty; });
    return g;
  }

  /* Category for a saved order item, by menu lookup. Saved orders
     don't store a category (and older orders never had one), so
     the menu is the source of truth. Item names are unique across
     categories, so a name match is unambiguous; an item no longer
     on the menu falls under "Other". */
  function categoryForItem(name) {
    if (MENU) {
      for (var i = 0; i < MENU.categories.length; i++) {
        var c = MENU.categories[i];
        var items = c.items || [];
        for (var j = 0; j < items.length; j++) {
          if (items[j].name === name) return { id: c.id, label: c.label };
        }
        var groups = c.groups || [];
        for (var g = 0; g < groups.length; g++) {
          for (var k = 0; k < groups[g].items.length; k++) {
            if (groups[g].items[k].name === name) return { id: c.id, label: c.label };
          }
        }
      }
    }
    return { id: "other", label: "Other" };
  }

  function topItemLabel(name, size) {
    return size ? size + " " + name : name;
  }

  /* Sort aggregated rows by gross or count, highest first; ties
     break alphabetically so the order is stable. */
  function sortTop(list, mode) {
    return list.slice().sort(function (a, b) {
      var va = mode === "count" ? a.qty : a.grossCents;
      var vb = mode === "count" ? b.qty : b.grossCents;
      if (vb !== va) return vb - va;
      return a.label < b.label ? -1 : (a.label > b.label ? 1 : 0);
    });
  }

  var WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var WEEKDAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  var MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July",
                     "August", "September", "October", "November", "December"];

  function fmtShortDay(ts) {
    var d = new Date(ts);
    return WEEKDAYS_SHORT[d.getDay()] + " " + MONTHS_SHORT[d.getMonth()] + " " + d.getDate();
  }
  function fmtLongDay(ts) {
    var d = new Date(ts);
    return WEEKDAYS_LONG[d.getDay()] + ", " + MONTHS_LONG[d.getMonth()] + " " +
      d.getDate() + ", " + d.getFullYear();
  }
  function fmtMonthDay(ts) {
    var d = new Date(ts);
    return MONTHS_SHORT[d.getMonth()] + " " + d.getDate();
  }
  function hourLabel(h) {
    if (h === 0) return "12 AM";
    if (h < 12) return h + " AM";
    if (h === 12) return "12 PM";
    return (h - 12) + " PM";
  }

  /* Pure report math over an order list. period: "today" | "week".
     Buckets are the hours with sales (today, in order) or all 7
     days, oldest first (week — days with no sales show $0.00). */
  function computeReport(orders, period) {
    var gross = 0;
    var itemAgg = {};   /* key: name + KEY_SEP + size */
    var catAgg = {};    /* key: category id */
    var empAgg = {};    /* key: employee name ("" = no employee on the order) */
    var hourAgg = {};   /* key: hour 0-23 */
    var dayAgg = {};    /* key: startOfDay(placedAt) */
    orders.forEach(function (o) {
      var og = orderGross(o);
      gross += og;
      var emp = o.employee || "";
      if (!empAgg[emp]) empAgg[emp] = { label: emp || "No employee", qty: 0, grossCents: 0 };
      empAgg[emp].qty += 1;
      empAgg[emp].grossCents += og;
      var h = new Date(o.placedAt).getHours();
      hourAgg[h] = (hourAgg[h] || 0) + og;
      var d = startOfDay(o.placedAt);
      dayAgg[d] = (dayAgg[d] || 0) + og;
      (o.items || []).forEach(function (it) {
        var lineGross = it.priceCents * it.qty;
        var key = it.name + KEY_SEP + (it.size || "");
        if (!itemAgg[key]) {
          itemAgg[key] = { label: topItemLabel(it.name, it.size || ""), qty: 0, grossCents: 0 };
        }
        itemAgg[key].qty += it.qty;
        itemAgg[key].grossCents += lineGross;
        var cat = categoryForItem(it.name);
        if (!catAgg[cat.id]) catAgg[cat.id] = { label: cat.label, qty: 0, grossCents: 0 };
        catAgg[cat.id].qty += it.qty;
        catAgg[cat.id].grossCents += lineGross;
      });
    });
    var items = Object.keys(itemAgg).map(function (k) { return itemAgg[k]; });
    var cats = Object.keys(catAgg).map(function (k) { return catAgg[k]; });
    var emps = Object.keys(empAgg).map(function (k) { return empAgg[k]; });
    var buckets = [];
    if (period === "week") {
      for (var i = 6; i >= 0; i--) {
        var ds = dayStartDaysAgo(i);
        buckets.push({ label: fmtShortDay(ds), grossCents: dayAgg[ds] || 0 });
      }
    } else {
      Object.keys(hourAgg).map(Number).sort(function (a, b) { return a - b; }).forEach(function (h) {
        buckets.push({ label: hourLabel(h), grossCents: hourAgg[h] });
      });
    }
    return {
      period: period,
      orderCount: orders.length,
      grossCents: gross,
      avgCents: orders.length ? Math.round(gross / orders.length) : 0,
      topItemsByGross: sortTop(items, "gross").slice(0, 10),
      topItemsByCount: sortTop(items, "count").slice(0, 10),
      topCategoriesByGross: sortTop(cats, "gross"),
      topCategoriesByCount: sortTop(cats, "count"),
      byEmployeeByGross: sortTop(emps, "gross"),
      byEmployeeByCount: sortTop(emps, "count"),
      buckets: buckets
    };
  }

  /* ---------------- HTML builders (pure, testable) ---------------- */
  function tabsHTML() {
    if (!MENU) return "";
    return MENU.categories.map(function (c) {
      return '<button type="button" class="tab-btn' + (c.id === state.tab ? " active" : "") +
        '" data-tab="' + c.id + '">' + esc(c.label) + "</button>";
    }).join("");
  }

  function itemButtonHTML(item, categoryId) {
    return '<button type="button" class="item-btn" data-name="' + esc(item.name) +
      '" data-price="' + item.price + '" data-cat="' + categoryId + '">' +
      '<span class="item-name">' + esc(item.name) + "</span>" +
      '<span class="item-price">' + fmt(toCents(item.price)) + "</span></button>";
  }

  function pizzaButtonHTML(pizza) {
    var low = Math.min(pizza.sizes["12"], pizza.sizes["16"], pizza.sizes["18"], pizza.sizes["gf"]);
    return '<button type="button" class="item-btn pizza" data-pizza="' + esc(pizza.name) + '">' +
      '<span class="item-name">' + esc(pizza.name) + "</span>" +
      '<span class="item-price">from ' + fmt(toCents(low)) + "</span></button>";
  }

  function gridHTML() {
    var cat = categoryById(state.tab);
    if (!cat) return "";
    if (cat.kind === "pizzas") {
      return cat.items.map(pizzaButtonHTML).join("");
    }
    if (cat.kind === "grouped") {
      /* Drinks: the jump chips filter the screen to one group
         instead of scrolling to it, so tapping "Cans" swaps the
         whole grid to cans. drinkGroup null = show every group. */
      var html = "";
      cat.groups.forEach(function (g, gi) {
        if (state.drinkGroup !== null && state.drinkGroup !== gi) return;
        html += '<h3 class="group-head" id="drink-group-' + gi + '">' + esc(g.label) + "</h3>";
        html += g.items.map(function (it) { return itemButtonHTML(it, cat.id); }).join("");
      });
      return html;
    }
    return cat.items.map(function (it) { return itemButtonHTML(it, cat.id); }).join("");
  }

  function drinkJumpHTML() {
    var cat = categoryById("drinks");
    if (!cat || state.tab !== "drinks") return "";
    /* "All" plus one chip per group. The chips filter the screen
       (see onJumpClick) — they stay pinned at the top, so Draft and
       Cans are one tap apart. */
    var html = '<button type="button" class="jump-chip' +
      (state.drinkGroup === null ? " active" : "") + '" data-group="all">All</button>';
    return html + cat.groups.map(function (g, gi) {
      return '<button type="button" class="jump-chip' +
        (state.drinkGroup === gi ? " active" : "") + '" data-group="' + gi + '">' +
        esc(g.label) + "</button>";
    }).join("");
  }

  /* Newest line first, so what was just added is at the top without
     scrolling. Display order only — the cart array itself stays in
     the order items were added, so totals, merging, and saved
     orders are unaffected. */
  function cartLinesHTML() {
    return state.cart.slice().reverse().map(function (l) {
      var sizePart = l.size ? ' <span class="line-size">' + esc(l.size) + "</span>" : "";
      /* Lines built by a modifier flow are tappable: tap the item
         (or the Edit button) to reopen the flow and change it.
         Plain grid items have no flow and stay as they are. */
      var editAttr = l.flow ? ' data-edit="' + esc(l.key) + '"' : "";
      var detailPart = l.detail
        ? '<div class="line-detail"' + editAttr + '>' + esc(l.detail) + "</div>" : "";
      var editBtn = l.flow
        ? '<button type="button" class="line-edit" data-edit="' + esc(l.key) + '">Edit</button>' : "";
      return '<div class="cart-line">' +
        '<div class="line-top"' + editAttr + '><span class="line-name">' + esc(l.name) + sizePart + "</span>" +
        '<span class="line-total">' + fmt(l.priceCents * l.qty) + "</span></div>" +
        detailPart +
        '<div class="line-controls">' +
        '<button type="button" class="qty-btn" data-qty="-1" data-key="' + esc(l.key) + '">&minus;</button>' +
        '<span class="qty">' + l.qty + "</span>" +
        '<button type="button" class="qty-btn" data-qty="1" data-key="' + esc(l.key) + '">+</button>' +
        editBtn +
        '<button type="button" class="line-remove" data-remove="' + esc(l.key) + '">Remove</button>' +
        "</div>" +
        '<input class="line-notes" type="text" placeholder="Notes, e.g. extra cheese, no onions" ' +
        'value="' + esc(l.notes) + '" data-notes="' + esc(l.key) + '" maxlength="80">' +
        "</div>";
    }).join("");
  }

  function ordersHTML() {
    var list = todaysOrders().slice().reverse();
    if (list.length === 0) {
      return '<div class="orders-empty">No orders sent yet today.</div>';
    }
    return list.map(function (o) {
      var time = new Date(o.placedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      var who = o.name ? " &middot; " + esc(o.name) : "";
      var items = o.items.map(function (it) {
        var size = it.size ? " " + esc(it.size) : "";
        var detail = it.detail ? ' <span class="order-detail">' + esc(it.detail) + "</span>" : "";
        var notes = it.notes ? ' <em>(' + esc(it.notes) + ")</em>" : "";
        return "<li>" + it.qty + " &times; " + esc(it.name) + size + detail + notes + "</li>";
      }).join("");
      return '<div class="order-card">' +
        '<div class="order-card-top"><span class="order-num">Order #' + o.number + "</span>" +
        '<span class="order-total">' + fmt(o.totalCents) + "</span></div>" +
        '<div class="order-meta">' + time + " &middot; " +
        (o.type === "dine-in" ? "Dine-in" : "Pickup") + who +
        (o.employee ? " &middot; " + esc(o.employee) : "") + "</div>" +
        '<span class="order-status">' + esc(o.status) + " (demo)</span>" +
        "<ul class='order-items'>" + items + "</ul>" +
        '<button type="button" class="order-receipt" data-print-receipt="' + o.number + '">Receipt</button>' +
        '<button type="button" class="order-remove" data-remove-order="' + o.number + '">Remove order</button></div>';
    }).join("");
  }

  /* ---------------- receipt (print) ----------------
     The front register printer (Star TSP143IIILAN) has no CloudPRNT,
     so the receipt prints from this iPad instead: "Print receipt"
     fills a print-only area with the same layout as the Worker's
     CloudPRNT receipt (see receiptDoc in worker.js) and calls
     window.print(), which opens the iPad's print dialog — pick the
     front printer (AirPrint). The layout matches the Square receipt
     Vince sent (Dec 4 2026): logo, business name + address with
     date/time/employee on the right, ticket number, FOR HERE /
     TAKEOUT, items with mods + prices, Subtotal / Sales Tax / Total,
     the cash-discount notice from the in-store sign, the gratuity
     line, "Thank you!!!". No surcharge wording anywhere — the
     surcharge is being turned off; the cash-discount wording
     replaces it. This works offline (the receipt is built from the
     saved order on this iPad); it never touches the network. */
  function receiptWhen(order) {
    var d = new Date(order.placedAt || Date.now());
    if (isNaN(d.getTime())) return { date: "", time: "" };
    return {
      date: d.toLocaleString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", year: "numeric" }),
      time: d.toLocaleString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit", hour12: true })
    };
  }

  /* Same half-prefix parsing as the Worker's receiptModPrefixes:
     the detail's "Whole: A, B. Right: C" segments tell which mods
     were on a half. "Whole" and anything else get no prefix. */
  function receiptModPrefixes(detail) {
    var map = {};
    var d = String(detail || "").replace(/^\+ /, "");
    d = d.split(" · ")[0];
    d.split(". ").forEach(function (seg) {
      var m = seg.match(/^(Left|Right|Whole):\s*(.*)$/);
      if (!m || m[1] === "Whole") return;
      m[2].split(",").forEach(function (n) {
        var name = n.trim();
        if (name) map[name] = m[1];
      });
    });
    return map;
  }

  /* Mods with prices for the receipt ("Bacon ($1.50), Right
     Mushrooms ($0.45)"). $0 mods show as just the name; "Dry"
     reads "sandwich is dry", matching the ticket wording. */
  function receiptModsLine(it) {
    var mods = Array.isArray(it.mods) ? it.mods : [];
    if (!mods.length) return "";
    var prefixByName = receiptModPrefixes(it.detail || "");
    var parts = mods.map(function (m) {
      if (!m || !m.name) return "";
      var name = m.name === "Dry" ? "sandwich is dry" : m.name;
      var prefix = prefixByName[m.name] || "";
      var label = prefix ? prefix + " " + name : name;
      var cents = Number.isInteger(m.priceCents) ? m.priceCents : 0;
      return cents > 0 ? label + " (" + fmt(cents) + ")" : label;
    }).filter(Boolean);
    return parts.join(", ");
  }

  function receiptItemHTML(it) {
    var size = it.size ? esc(it.size) + " " : "";
    var name = size + esc(it.name) + " \u00d7 " + (it.qty || 1);
    var html = '<div class="rc-item"><span>' + name + "</span><span>" +
      fmt((it.priceCents || 0) * (it.qty || 1)) + "</span></div>";
    var mods = receiptModsLine(it);
    if (mods) html += '<div class="rc-mods">' + esc(mods) + "</div>";
    if (it.notes) html += '<div class="rc-mods">Note: ' + esc(it.notes) + "</div>";
    return html;
  }

  function receiptTotalRow(label, cents) {
    if (!Number.isInteger(cents)) return "";
    return '<div class="rc-row"><span>' + esc(label) + "</span><span>" + fmt(cents) + "</span></div>";
  }

  /* The full customer receipt as HTML, mirroring receiptDoc in
     worker.js line for line (same order, same wording). The logo is
     the repo's logo.png; the CloudPRNT receipt uses the same image
     as a Star raster bitmap. */
  function receiptHTML(order) {
    if (!order) return "";
    var emp = order.employee || "";
    var when = receiptWhen(order);
    var html = '<div class="rc-receipt">' +
      '<div class="rc-logo"><img src="logo.png" alt="Beacon Pizza &amp; Tap House"></div>' +
      '<div class="rc-biz">Beacon Pizza and Tap House LLC.</div>' +
      '<div class="rc-addr"><span>30401 N Old Highway 95<br>Athol, ID 83801-5261<br>(208) 561-5333<br>www.BeaconPizzaTapHouse.com</span>' +
      '<span class="rc-when">' + esc(when.date) + "<br>" + esc(when.time) +
      (emp ? "<br>" + esc(emp) : "") + "</span></div>" +
      '<div class="rc-div"></div>' +
      '<div class="rc-ticket">Ticket: #' + order.number +
      (order.name ? "  " + esc(order.name) : "") + "</div>" +
      '<div class="rc-div"></div>' +
      '<div class="rc-here">' + (order.type === "dine-in" ? "FOR HERE" : "TAKEOUT") + "</div>" +
      '<div class="rc-div"></div>';
    (order.items || []).forEach(function (it) { html += receiptItemHTML(it); });
    html += '<div class="rc-div"></div>' +
      receiptTotalRow("Subtotal", order.subtotalCents);
    if (order.discountCents > 0) {
      html += '<div class="rc-row"><span>Cash discount (3%)</span><span>-' + fmt(order.discountCents) + "</span></div>";
    }
    html += receiptTotalRow("Sales Tax", order.taxCents) +
      '<div class="rc-total"><span>Total</span><span>' + fmt(order.totalCents) + "</span></div>" +
      '<div class="rc-div"></div>' +
      '<div class="rc-note">Menu prices are our standard prices for payment by card. Pay cash and receive a 3% discount. No surcharge is added to card payments.</div>' +
      '<div class="rc-note">Parties of 8 or more automatic 18% gratuity will be added.</div>' +
      '<div class="rc-thanks">Thank you!!!</div>' +
      "</div>";
    return html;
  }

  /* Fill the print-only area and open the iPad's print dialog.
     Returns true when the dialog was opened, false when there is
     no print function (e.g. the test harness) — the receipt HTML is
     still written into #print-area either way. */
  function printReceipt(order) {
    if (!order) return false;
    var area = el("print-area");
    if (!area) return false;
    area.innerHTML = receiptHTML(order);
    if (typeof window !== "undefined" && typeof window.print === "function") {
      window.print();
      return true;
    }
    return false;
  }

  /* ---------------- report view ---------------- */
  function segToggleHTML(name, options, active) {
    return '<div class="seg-toggle" role="group">' + options.map(function (o) {
      return '<button type="button" class="seg-btn' + (o.value === active ? " active" : "") +
        '" data-report-' + name + '="' + o.value + '">' + esc(o.label) + "</button>";
    }).join("") + "</div>";
  }

  function summaryCardsHTML(r) {
    return '<div class="report-cards">' +
      '<div class="report-card"><span class="report-value">' + fmt(r.grossCents) +
      '</span><span class="report-label">Gross sales</span></div>' +
      '<div class="report-card"><span class="report-value">' + r.orderCount +
      '</span><span class="report-label">Orders</span></div>' +
      '<div class="report-card"><span class="report-value">' + fmt(r.avgCents) +
      '</span><span class="report-label">Average sale</span></div>' +
      "</div>";
  }

  function topListHTML(rows, mode) {
    if (rows.length === 0) return '<p class="report-none">Nothing sold in this period.</p>';
    return '<div class="report-list">' + rows.map(function (r) {
      var value = mode === "count" ? String(r.qty) : fmt(r.grossCents);
      return '<div class="report-row"><span class="report-row-name">' + esc(r.label) + "</span>" +
        '<span class="report-row-value">' + value + "</span></div>";
    }).join("") + "</div>";
  }

  /* Plain CSS bars — no chart library. Each bar's width is its
     share of the biggest bucket in the list. */
  function barsHTML(buckets) {
    if (buckets.length === 0) return '<p class="report-none">Nothing sold in this period.</p>';
    var max = 0;
    buckets.forEach(function (b) { if (b.grossCents > max) max = b.grossCents; });
    return '<div class="bar-list">' + buckets.map(function (b) {
      var pct = max > 0 ? Math.round(b.grossCents / max * 100) : 0;
      return '<div class="bar-row"><span class="bar-label">' + esc(b.label) + "</span>" +
        '<span class="bar-track"><span class="bar-fill" style="width: ' + pct + '%"></span></span>' +
        '<span class="bar-value">' + fmt(b.grossCents) + "</span></div>";
    }).join("") + "</div>";
  }

  function reportsHTML() {
    var period = state.report.period;
    var r = computeReport(reportOrders(period), period);
    var sub = period === "week"
      ? fmtMonthDay(dayStartDaysAgo(6)) + " \u2013 " + fmtMonthDay(Date.now()) +
        ", " + new Date().getFullYear()
      : fmtLongDay(Date.now());
    var html = '<p class="report-sub">' + esc(sub) + "</p>" +
      segToggleHTML("period",
        [{ value: "today", label: "Today" }, { value: "week", label: "This week" }], period) +
      summaryCardsHTML(r);
    if (r.orderCount === 0) {
      html += '<div class="report-empty">No orders sent yet.</div>';
    } else {
      html += '<h3 class="report-section">Top items</h3>' +
        segToggleHTML("items-mode",
          [{ value: "gross", label: "Gross" }, { value: "count", label: "Count" }],
          state.report.itemsMode) +
        topListHTML(state.report.itemsMode === "count" ? r.topItemsByCount : r.topItemsByGross,
          state.report.itemsMode);
      html += '<h3 class="report-section">Top categories</h3>' +
        segToggleHTML("cats-mode",
          [{ value: "gross", label: "Gross" }, { value: "count", label: "Count" }],
          state.report.catsMode) +
        topListHTML(state.report.catsMode === "count" ? r.topCategoriesByCount : r.topCategoriesByGross,
          state.report.catsMode);
      html += '<h3 class="report-section">By employee</h3>' +
        segToggleHTML("emps-mode",
          [{ value: "gross", label: "Gross" }, { value: "count", label: "Orders" }],
          state.report.empsMode) +
        topListHTML(state.report.empsMode === "count" ? r.byEmployeeByCount : r.byEmployeeByGross,
          state.report.empsMode);
      html += '<h3 class="report-section">' +
        (period === "week" ? "Sales by day" : "Sales by hour") + "</h3>" +
        barsHTML(r.buckets);
    }
    html += '<p class="report-note">Totals cover orders taken on this iPad only.</p>' +
      '<p class="report-note">Card/cash and fees come with the Square link-up.</p>' +
      '<button type="button" class="report-change-pin" data-report-change-pin>Change code</button>';
    return html;
  }

  function renderReports() {
    var body = el("reports-body");
    if (body) body.innerHTML = reportsHTML();
  }

  function onReportsClick(e) {
    var changeBtn = closestBtn(e.target, "data-report-change-pin");
    if (changeBtn) { changePin(); return; }
    var periodBtn = closestBtn(e.target, "data-report-period");
    if (periodBtn) {
      state.report.period = periodBtn.getAttribute("data-report-period");
      renderReports();
      return;
    }
    var itemsBtn = closestBtn(e.target, "data-report-items-mode");
    if (itemsBtn) {
      state.report.itemsMode = itemsBtn.getAttribute("data-report-items-mode");
      renderReports();
      return;
    }
    var catsBtn = closestBtn(e.target, "data-report-cats-mode");
    if (catsBtn) {
      state.report.catsMode = catsBtn.getAttribute("data-report-cats-mode");
      renderReports();
      return;
    }
    var empsBtn = closestBtn(e.target, "data-report-emps-mode");
    if (empsBtn) {
      state.report.empsMode = empsBtn.getAttribute("data-report-emps-mode");
      renderReports();
    }
  }

  /* ---------------- employee login (PIN-only) ----------------
     PIN-only login (Vince, Dec 4 2026): the POS shows the PIN pad,
     the employee types their unique 4-digit code, and the code
     itself identifies who they are — no name picker, one step.
     The code->name map lives ONLY in this iPad's localStorage
     (EMPLOYEE_CODES_KEY). Vince sets the four codes in the manager
     setup; nothing about the codes is in this file. The PIN check
     is local and works fully offline. This is separate from the
     Reports PIN lock (different codes, different storage key). */

  /* The code->name map from localStorage (a JSON object whose keys
     are 4-digit codes and whose values are employee names).
     Returns {} when nothing is set yet or the stored value is
     junk. Only 4-digit codes for people on EMPLOYEE_NAMES count. */
  function loadEmployeeCodes() {
    var raw = lsGet(EMPLOYEE_CODES_KEY);
    if (typeof raw !== "string" || !raw) return {};
    var map;
    try { map = JSON.parse(raw); } catch (e) { return {}; }
    if (!map || typeof map !== "object") return {};
    var out = {};
    Object.keys(map).forEach(function (code) {
      var name = map[code];
      if (/^\d{4}$/.test(code) && EMPLOYEE_NAMES.indexOf(name) !== -1) out[code] = name;
    });
    return out;
  }

  /* True when every one of the four has a code. Until then the
     manager setup opens on load and nobody can log in. */
  function employeeCodesSet() {
    var map = loadEmployeeCodes();
    return EMPLOYEE_NAMES.every(function (name) {
      return Object.keys(map).some(function (code) { return map[code] === name; });
    });
  }

  /* Save the four codes. nameToCode maps each person to their
     4-digit code. Returns { ok: true } on success, or
     { ok: false, error } when a code is missing, not 4 digits, or
     used by two people — and in that case nothing is stored (the
     old codes stay). */
  function saveEmployeeCodes(nameToCode) {
    if (!nameToCode || typeof nameToCode !== "object") {
      return { ok: false, error: "Enter a code for each person." };
    }
    var seen = {};
    for (var i = 0; i < EMPLOYEE_NAMES.length; i++) {
      var name = EMPLOYEE_NAMES[i];
      var code = nameToCode[name];
      if (typeof code !== "string" || !/^\d{4}$/.test(code)) {
        return { ok: false, error: name + " needs a 4-digit code." };
      }
      if (seen[code]) {
        return { ok: false, error: "Two people can't share a code." };
      }
      seen[code] = name;
    }
    lsSet(EMPLOYEE_CODES_KEY, JSON.stringify(seen));
    return { ok: true };
  }

  /* Manager reset (used by the setup's "clear" path and by tests):
     forgets every code. After this, the setup opens on load again. */
  function clearEmployeeCodes() {
    lsRemove(EMPLOYEE_CODES_KEY);
  }

  /* Pure login check: a 4-digit code -> the person it belongs to.
     On success the employee is logged in (and the name persisted). */
  function employeeLoginByCode(code) {
    var map = loadEmployeeCodes();
    var name = map[String(code)];
    if (!name) return false;
    setEmployee(name);
    return true;
  }

  function setEmployee(name) {
    state.employee = name || null;
    lsSet(EMPLOYEE_KEY, name || "");
    renderEmployeeChip();
    resetEmployeeIdleTimer();
  }

  function clearEmployee() {
    setEmployee(null);
    clearEmployeeIdleTimer();
  }

  function renderEmployeeChip() {
    var chip = el("employee-chip");
    if (!chip) return;
    chip.textContent = state.employee ? state.employee : "Log in";
    chip.title = state.employee
      ? "Logged in as " + state.employee + " — tap to switch"
      : "Tap to log in — every ticket shows who took the order";
  }

  /* ---------------- manager setup (Vince sets the codes) ----------------
     First run, or "Manager setup" on the login pad: one row per
     person, a 4-digit code box each. A blank box keeps that
     person's existing code; a filled box replaces it. Codes are
     stored on this iPad only — never shown back, never in a file. */
  function employeeSetupHTML() {
    var map = loadEmployeeCodes();
    var byName = {};
    Object.keys(map).forEach(function (code) { byName[map[code]] = code; });
    return EMPLOYEE_NAMES.map(function (name) {
      var set = !!byName[name];
      return '<div class="employee-setup-row">' +
        '<span class="employee-setup-name">' + esc(name) + "</span>" +
        '<span class="employee-setup-status">' + (set ? "Code set" : "Not set") + "</span>" +
        '<input id="emp-code-' + esc(name) + '" class="employee-setup-code" ' +
        'type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" ' +
        'autocomplete="off" placeholder="' + (set ? "New code" : "4-digit code") + '">' +
        "</div>";
    }).join("");
  }

  function openEmployeeSetup() {
    var list = el("employee-setup-list");
    if (list) list.innerHTML = employeeSetupHTML();
    var err = el("employee-setup-error");
    if (err) err.textContent = "";
    /* Hard lock: on first run (no codes set yet) there is no Cancel
       — the setup cannot be skipped, or the POS would open with no
       login at all. Once codes exist, Cancel is available. */
    var cancelBtn = el("employee-setup-cancel");
    if (cancelBtn) cancelBtn.hidden = !employeeCodesSet();
    var m = el("employee-setup-modal");
    if (m) m.hidden = false;
  }

  function closeEmployeeSetup() {
    var m = el("employee-setup-modal");
    if (m) m.hidden = true;
  }

  /* Read the four code boxes (blank = keep the existing code for
     that person), save, and on success close the setup and show
     the login pad. Returns true when the codes were saved. */
  function saveEmployeeSetupFromInputs() {
    var map = loadEmployeeCodes();
    var byName = {};
    Object.keys(map).forEach(function (code) { byName[map[code]] = code; });
    var nameToCode = {};
    EMPLOYEE_NAMES.forEach(function (name) {
      var input = el("emp-code-" + name);
      var typed = input ? String(input.value || "").trim() : "";
      nameToCode[name] = typed || byName[name] || "";
    });
    var res = saveEmployeeCodes(nameToCode);
    var err = el("employee-setup-error");
    if (!res.ok) {
      if (err) err.textContent = res.error;
      return false;
    }
    if (err) err.textContent = "";
    closeEmployeeSetup();
    if (!state.employee) openPinPad("employee");
    return true;
  }

  /* ---------------- auto-logout ----------------
     "Resets after no motion" (Vince). Any tap or keypress calls
     noteEmployeeActivity(), which re-arms the timer. The timer
     only runs while someone is logged in AND the cart is empty —
     it never logs anyone out mid-order, and the cart is never
     cleared by a logout. Once the order is sent (or the cart is
     cleared) the timer starts again from the next activity. */
  function clearEmployeeIdleTimer() {
    if (employeeIdleTimer !== null) {
      clearTimeout(employeeIdleTimer);
      employeeIdleTimer = null;
    }
    state.employeeIdleArmed = false;
  }

  function resetEmployeeIdleTimer() {
    clearEmployeeIdleTimer();
    /* Nobody logged in, or an order is being built — no timer. */
    if (!state.employee || state.cart.length > 0) return;
    state.employeeIdleArmed = true;
    employeeIdleTimer = setTimeout(function () {
      employeeIdleTimer = null;
      state.employeeIdleArmed = false;
      employeeIdleLogout();
    }, EMPLOYEE_IDLE_TIMEOUT_MS);
  }

  /* The timer fired (or a test called this directly): log out —
     but only when no order is being built. */
  function employeeIdleLogout() {
    if (state.cart.length > 0) {
      /* Mid-order: stay logged in, try again later. */
      resetEmployeeIdleTimer();
      return;
    }
    clearEmployee();
    openPinPad("employee");
  }

  /* Any tap/keypress on the POS. Called from the document-level
     listeners bound in init, and from renderCart (cart changes). */
  function noteEmployeeActivity() {
    resetEmployeeIdleTimer();
  }

  /* ---------------- reports PIN lock ----------------
     Vince's rule: employees must not see the sales numbers, so
     Reports asks for a 4-digit code every time it opens. The code
     lives ONLY in this iPad's localStorage (REPORTS_PIN_KEY) — it
     is never in the source (this repo is public) and never in any
     file. First tap on Reports with no code set asks to set one
     (enter twice to confirm). Once set, every tap asks for it; a
     wrong code just says "Wrong code, try again" and stays
     locked — no lockout, no hint. "Change code" inside Reports
     asks for the current code, then the new one twice. There is
     deliberately NO in-app reset — a forgotten code is reset by
     clearing the site's saved data in Safari settings (see
     README). The unlock itself is in-memory only
     (state.reportsUnlocked), so leaving Reports — or reloading —
     locks it again, and showView clears the report HTML from the
     page on the way out so no numbers linger in the DOM. The
     Orders view stays unlocked; the crew needs it. */
  function pinIsSet() {
    var v = lsGet(REPORTS_PIN_KEY);
    return typeof v === "string" && /^\d{4}$/.test(v);
  }

  function pinMatches(code) {
    return lsGet(REPORTS_PIN_KEY) === code;
  }

  /* Store a 4-digit code. Only called with a code the user just
     typed twice (setup / change) or by the test API. */
  function setPin(code) {
    if (typeof code !== "string" || !/^\d{4}$/.test(code)) return;
    lsSet(REPORTS_PIN_KEY, code);
  }

  function lockReports() {
    state.reportsUnlocked = false;
  }

  var PIN_PROMPTS = {
    setup: {
      "new": ["Set a code", "Pick a 4-digit code for Reports. Only people with the code can see the sales numbers."],
      "confirm": ["Set a code", "Enter it again to confirm."]
    },
    unlock: {
      "enter": ["Reports", "Enter the 4-digit code to see the sales numbers."]
    },
    change: {
      "current": ["Change code", "Enter your current code."],
      "new": ["Change code", "Enter a new 4-digit code."],
      "confirm": ["Change code", "Enter the new code again."]
    },
    employee: {
      /* PIN-only login: the code itself identifies the person, so
         there is no name to greet. */
      "enter": ["Log in", "Enter your 4-digit code."]
    }
  };

  /* mode: "setup" (no code yet) | "unlock" (code set) | "change".
     Steps: setup "new" -> "confirm"; unlock "enter"; change
     "current" -> "new" -> "confirm". */
  function openPinPad(mode) {
    var step = mode === "change" ? "current" : (mode === "setup" ? "new" : "enter");
    state.pin = { mode: mode, step: step, entry: "", first: "", error: "" };
    renderPinPad();
  }

  function closePinPad() {
    state.pin = null;
    renderPinPad();
  }

  function renderPinPad() {
    var modal = el("pin-modal");
    var p = state.pin;
    if (!p) {
      if (modal) modal.hidden = true;
      return;
    }
    if (modal) modal.hidden = false;
    var prompt = (PIN_PROMPTS[p.mode] || {})[p.step] || PIN_PROMPTS.unlock.enter;
    var title = el("pin-title"), sub = el("pin-sub"),
        dots = el("pin-dots"), err = el("pin-error"),
        mgrBtn = el("pin-manager-setup"), cancelBtn = el("pin-cancel");
    if (title) title.textContent = prompt[0];
    if (sub) sub.textContent = prompt[1];
    /* Hard lock (Vince, Dec 4 2026): on the employee login pad
       with nobody logged in, there is no way past except a valid
       code — so the Cancel button is hidden (a dead button would
       just confuse), and "Manager setup" is hidden too (an
       unauthenticated person must not reach the screen where the
       codes are changed). To change codes, log in first, then tap
       the employee chip and open the pad — both buttons show while
       someone is logged in. */
    var employeeLocked = (p.mode === "employee" && !state.employee);
    if (cancelBtn) cancelBtn.hidden = employeeLocked;
    /* "Manager setup" is only for the employee login pad — it is
       how Vince reaches the screen where the four codes are set.
       It shows only while someone is logged in. */
    if (mgrBtn) mgrBtn.hidden = p.mode !== "employee" || !state.employee;
    if (dots) {
      var html = "";
      for (var i = 0; i < 4; i++) {
        html += '<span class="pin-dot' + (i < p.entry.length ? " filled" : "") + '"></span>';
      }
      dots.innerHTML = html;
    }
    if (err) err.textContent = p.error || "";
  }

  /* The entry just hit 4 digits — evaluate it for the current
     mode/step. Success closes the pad (and opens Reports for
     setup/unlock); failure clears the entry and shows an error. */
  function pinSubmit() {
    var p = state.pin;
    if (!p || p.entry.length !== 4) return;
    var code = p.entry;
    if (p.mode === "employee") {
      /* PIN-only login: the 4-digit code itself identifies the
         person (looked up in the local code->name map). A wrong
         code just says so and lets them retry — no lockout. */
      if (employeeLoginByCode(code)) {
        closePinPad();
      } else {
        p.entry = "";
        p.error = "Wrong code, try again.";
      }
      return;
    }
    if (p.mode === "unlock") {
      if (pinMatches(code)) {
        state.reportsUnlocked = true;
        closePinPad();
        showView("reports");
      } else {
        p.entry = "";
        p.error = "Wrong code, try again.";
      }
      return;
    }
    if (p.mode === "setup") {
      if (p.step === "new") {
        p.first = code;
        p.entry = "";
        p.step = "confirm";
        return;
      }
      if (code === p.first) {
        setPin(code);
        state.reportsUnlocked = true;
        closePinPad();
        showView("reports");
      } else {
        p.entry = "";
        p.first = "";
        p.step = "new";
        p.error = "Codes didn't match, try again.";
      }
      return;
    }
    /* change */
    if (p.step === "current") {
      if (pinMatches(code)) {
        p.entry = "";
        p.step = "new";
      } else {
        p.entry = "";
        p.error = "Wrong code, try again.";
      }
      return;
    }
    if (p.step === "new") {
      p.first = code;
      p.entry = "";
      p.step = "confirm";
      return;
    }
    if (code === p.first) {
      setPin(code);
      closePinPad();
      /* already unlocked — stay in the reports view */
    } else {
      p.entry = "";
      p.first = "";
      p.step = "new";
      p.error = "Codes didn't match, try again.";
    }
  }

  function pinPress(d) {
    var p = state.pin;
    if (!p) return;
    if (typeof d !== "string" || d.length !== 1 || d < "0" || d > "9") return;
    if (p.entry.length >= 4) return;
    p.entry += d;
    p.error = "";
    if (p.entry.length === 4) pinSubmit();
    renderPinPad();
  }

  function pinBackspace() {
    var p = state.pin;
    if (!p || !p.entry) return;
    p.entry = p.entry.slice(0, -1);
    renderPinPad();
  }

  function pinCancel() {
    /* Hard lock (Vince, Dec 4 2026): the employee login pad cannot
       be cancelled when nobody is logged in — tapping Cancel (or
       the dark area around the pad) must not skip the login. The
       only way past is a valid 4-digit code. When someone IS
       logged in (switching users) or the pad is for Reports,
       Cancel just closes it. */
    if (state.pin && state.pin.mode === "employee" && !state.employee) return;
    closePinPad();
  }

  /* The one entry point to Reports: unlocked already, show it;
     otherwise prompt — setup when no code exists, unlock when one
     does. */
  function openReports() {
    if (state.reportsUnlocked) { showView("reports"); return; }
    openPinPad(pinIsSet() ? "unlock" : "setup");
  }

  function changePin() {
    openPinPad("change");
  }

  function onPinClick(e) {
    var key = closestBtn(e.target, "data-pin-key");
    if (!key) return;
    var k = key.getAttribute("data-pin-key");
    if (k === "back") pinBackspace();
    else pinPress(k);
  }

  /* ---------------- DOM rendering ---------------- */
  function el(id) {
    return (typeof document !== "undefined") ? document.getElementById(id) : null;
  }

  function renderTabs() {
    var t = el("tabs");
    if (t) t.innerHTML = tabsHTML();
  }

  function renderGrid() {
    var g = el("grid");
    if (g) g.innerHTML = gridHTML();
    var j = el("drink-jump");
    if (j) {
      j.innerHTML = drinkJumpHTML();
      j.hidden = (state.tab !== "drinks");
    }
  }

  function renderCart() {
    var lines = el("cart-lines");
    if (lines) lines.innerHTML = cartLinesHTML();
    var empty = el("cart-empty");
    if (empty) empty.hidden = state.cart.length > 0;
    /* Cart changes are activity: a non-empty cart stops the
       auto-logout timer (never log out mid-order); an emptied cart
       (order sent / cleared) starts it again. */
    noteEmployeeActivity();
    var totals = cartTotals();
    var sub = el("subtotal"), disc = el("discount"), discRow = el("discount-row"),
        tax = el("tax"), tot = el("total"), send = el("send-btn");
    if (sub) sub.textContent = fmt(totals.subtotalCents);
    if (disc) disc.textContent = "-" + fmt(totals.discountCents);
    if (discRow) discRow.hidden = totals.discountCents <= 0;
    if (tax) tax.textContent = fmt(totals.taxCents);
    if (tot) tot.textContent = fmt(totals.totalCents);
    if (send) send.disabled = state.cart.length === 0;
    renderPayButtons();
  }

  function renderOrdersCount() {
    var c = el("orders-count");
    if (c) c.textContent = String(todaysOrders().length);
  }

  function renderTypeButtons() {
    var wrap = el("order-type");
    if (!wrap) return;
    var btns = wrap.querySelectorAll ? wrap.querySelectorAll(".type-btn") : [];
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute && btns[i].getAttribute("data-type") === state.orderType;
      if (btns[i].classList) btns[i].classList.toggle("active", !!on);
    }
  }

  function renderPayButtons() {
    var wrap = el("pay-method");
    if (!wrap) return;
    var btns = wrap.querySelectorAll ? wrap.querySelectorAll(".type-btn") : [];
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute && btns[i].getAttribute("data-pay") === state.payMethod;
      if (btns[i].classList) btns[i].classList.toggle("active", !!on);
    }
  }

  function showView(view) {
    if (view === "reports" && !state.reportsUnlocked) {
      openReports();
      return;
    }
    if (view !== "reports") {
      /* Leaving Reports locks it again and clears the numbers
         from the page, so they don't linger in the DOM. */
      state.reportsUnlocked = false;
      var rb = el("reports-body");
      if (rb) rb.innerHTML = "";
    }
    state.view = view;
    var ov = el("order-view"), xv = el("orders-view"), rv = el("reports-view"), tabs = el("tabs");
    if (ov) ov.hidden = view !== "order";
    if (xv) xv.hidden = view !== "orders";
    if (rv) rv.hidden = view !== "reports";
    if (tabs) tabs.hidden = view !== "order";
    if (view === "orders") {
      var list = el("orders-list");
      if (list) list.innerHTML = ordersHTML();
    }
    if (view === "reports") renderReports();
    renderOrdersCount();
  }

  function openSizePicker(pizzaName) {
    var cat = categoryById("pizzas");
    if (!cat) return;
    var pizza = null;
    for (var i = 0; i < cat.items.length; i++) {
      if (cat.items[i].name === pizzaName) { pizza = cat.items[i]; break; }
    }
    if (!pizza) return;
    state.pendingPizza = pizza;
    var title = el("size-modal-title");
    if (title) title.textContent = pizza.name;
    var opts = el("size-options");
    if (opts) {
      opts.innerHTML = SIZE_ORDER.map(function (s) {
        return '<button type="button" class="size-btn" data-size="' + s + '">' +
          "<span>" + (s === "gf" ? "Gluten-free 10\u2033" : s + "\u2033") + "</span>" +
          '<span class="size-price">' + fmt(toCents(pizza.sizes[s])) + "</span></button>";
      }).join("");
    }
    var modal = el("size-modal");
    if (modal) modal.hidden = false;
  }

  function closeSizePicker() {
    state.pendingPizza = null;
    var modal = el("size-modal");
    if (modal) modal.hidden = true;
  }

  /* ---------------- modifier flows ----------------
     One question per window, big buttons, Back on every step.
     Pizza: size (size picker) -> coverage (Whole / Left half / Right
     half; specialty pizzas also offer "No extra toppings") ->
     toppings for the first half -> toppings for the other half
     (half-and-half only; Done with nothing picked leaves that half
     plain — cheese only on Build Your Own, the base pizza on a
     specialty) -> sauces on the side (same 6 sauces + steppers as
     wings, $0.50 each; Done with nothing = no sauces). "No extra
     toppings" skips the toppings step but still offers sauces.
     Wings: flavor -> half flavors (only for 1/2 & 1/2)
     -> celery -> extras. Sandwich: cheese -> veggies -> meats
     -> condiments (each step multi-pick, Done with nothing = no
     change; "No changes" on the first step adds the sandwich
     plain). The Meatball Sub starts with a bread step instead —
     "With Bread" or "No Bread", both $0 (Vince, Dec 4 2026);
     Back from cheese returns to it. Pasta:
     sauce -> noodle -> add-ins (sauce and noodle are single-pick
     with a Skip button; add-ins are multi-pick). Soup: one add-ons
     window (cheese + veggies + extras, multi-pick; Done with
     nothing = plain soup). Single-pick steps advance on tap; multi-pick steps have
     a Done button. Back returns to the previous step, or to the size
     picker for pizzas / closes the flow for wings, sandwiches,
     pastas, and soups. */
  function startPizzaFlow(pizzaName, sizeKey) {
    var isBYO = pizzaName === BYO_NAME;
    state.flow = {
      kind: "pizza", pizzaName: pizzaName, sizeKey: sizeKey, isBYO: isBYO,
      step: "coverage",
      coverage: null,
      side: null, halfStep: 1,
      picked: {}, pickedOrder: [],
      /* one pick set per side, so Back keeps each half's toppings */
      picksBySide: { left: { picked: {}, pickedOrder: [] },
                     right: { picked: {}, pickedOrder: [] } },
      /* sauces on the side take multiples: name -> qty, in tap order */
      sauces: {}, saucesOrder: []
    };
    renderFlow();
    var modal = el("flow-modal");
    if (modal) modal.hidden = false;
  }

  function startWingFlow(name, priceCents) {
    state.flow = {
      kind: "wings", name: name, priceCents: priceCents,
      boneIn: name.indexOf("Bone-in") === 0,
      step: "flavor", flavor: null, halves: [], celery: null,
      flats: "none", dryRub: false,
      /* sauces on the side take multiples: name -> qty, in tap order */
      sauces: {}, saucesOrder: []
    };
    renderFlow();
    var modal = el("flow-modal");
    if (modal) modal.hidden = false;
  }

  /* Only the Meatball Sub offers a bread choice (Vince, Dec 4
     2026): "With Bread" or "No Bread", both $0, same price either
     way. The bread step opens the flow for that sandwich only;
     every other sandwich starts at cheese, as before. */
  var SANDWICH_BREAD_OPTIONS = [
    { name: "With Bread", display: "With Bread", priceCents: 0 },
    { name: "No Bread", display: "No Bread", priceCents: 0 }
  ];
  function sandwichHasBreadStep(name) { return name === "Meatball Sub"; }

  function startSandwichFlow(name, priceCents) {
    state.flow = {
      kind: "sandwich", name: name, priceCents: priceCents,
      step: sandwichHasBreadStep(name) ? "bread" : "cheese",
      bread: null,
      cheese: {}, cheeseOrder: [],
      veggies: {}, veggiesOrder: [],
      meats: {}, meatsOrder: [],
      condiments: {}, condimentsOrder: []
    };
    renderFlow();
    var modal = el("flow-modal");
    if (modal) modal.hidden = false;
  }

  function startPastaFlow(name, priceCents) {
    state.flow = {
      kind: "pasta", name: name, priceCents: priceCents,
      step: "sauce", sauce: null, noodle: null,
      addins: {}, addinsOrder: []
    };
    renderFlow();
    var modal = el("flow-modal");
    if (modal) modal.hidden = false;
  }

  function startSoupFlow(name, priceCents) {
    state.flow = {
      kind: "soup", name: name, priceCents: priceCents,
      step: "addons",
      extras: {}, extrasOrder: []
    };
    renderFlow();
    var modal = el("flow-modal");
    if (modal) modal.hidden = false;
  }

  function closeFlow() {
    state.flow = null;
    state.editingKey = null; /* an edit abandoned mid-flow stays as it was */
    var modal = el("flow-modal");
    if (modal) modal.hidden = true;
  }

  /* Rebuild a pick set ({ name: true }) from a tap-order list. */
  function setFromOrder(order) {
    var s = {};
    (order || []).forEach(function (n) { s[n] = true; });
    return s;
  }

  /* Snapshot the parts of a finished flow that an edit needs to
     reopen it with the same picks. Plain data only (strings,
     numbers, arrays, plain objects), deep-copied so later picks in
     the edit flow never mutate the line's stored copy. */
  function flowPayload(f) {
    if (!f) return null;
    var sauces = JSON.parse(JSON.stringify(f.sauces || {}));
    var saucesOrder = (f.saucesOrder || []).slice();
    if (f.kind === "pizza") {
      return { kind: "pizza", pizzaName: f.pizzaName, sizeKey: f.sizeKey,
        coverage: f.coverage,
        pickedOrder: (f.pickedOrder || []).slice(),
        picksBySide: JSON.parse(JSON.stringify(f.picksBySide)),
        sauces: sauces, saucesOrder: saucesOrder };
    }
    if (f.kind === "wings") {
      return { kind: "wings", name: f.name, priceCents: f.priceCents,
        flavor: f.flavor, halves: (f.halves || []).slice(), celery: f.celery,
        flats: f.flats, dryRub: f.dryRub, sauces: sauces, saucesOrder: saucesOrder };
    }
    if (f.kind === "sandwich") {
      return { kind: "sandwich", name: f.name, priceCents: f.priceCents,
        bread: f.bread,
        cheeseOrder: (f.cheeseOrder || []).slice(),
        veggiesOrder: (f.veggiesOrder || []).slice(),
        meatsOrder: (f.meatsOrder || []).slice(),
        condimentsOrder: (f.condimentsOrder || []).slice() };
    }
    if (f.kind === "pasta") {
      return { kind: "pasta", name: f.name, priceCents: f.priceCents,
        sauce: f.sauce, noodle: f.noodle,
        addinsOrder: (f.addinsOrder || []).slice() };
    }
    if (f.kind === "soup") {
      return { kind: "soup", name: f.name, priceCents: f.priceCents,
        extrasOrder: (f.extrasOrder || []).slice() };
    }
    return null;
  }

  /* Tap a cart line to change it: reopen its modifier flow with the
     same picks already selected, so the crew changes what the
     customer asked for instead of removing the line and starting
     over. Only lines built by a flow carry a payload (plain grid
     items have none and are not editable). Returns false when the
     line cannot be edited. When the flow finishes, addFlowLine
     swaps one unit of the original line for the edited one. */
  function startEditFlow(key) {
    var line = findLine(key);
    if (!line || !line.flow) return false;
    var p = line.flow;
    var f = null;
    if (p.kind === "pizza") {
      f = { kind: "pizza", pizzaName: p.pizzaName, sizeKey: p.sizeKey,
        isBYO: p.pizzaName === BYO_NAME, step: "toppings",
        coverage: p.coverage,
        side: (p.coverage === "left" || p.coverage === "right") ? p.coverage : null,
        halfStep: 1,
        picked: setFromOrder(p.pickedOrder), pickedOrder: p.pickedOrder.slice(),
        picksBySide: JSON.parse(JSON.stringify(p.picksBySide)),
        sauces: JSON.parse(JSON.stringify(p.sauces)),
        saucesOrder: p.saucesOrder.slice() };
    } else if (p.kind === "wings") {
      f = { kind: "wings", name: p.name, priceCents: p.priceCents,
        boneIn: p.name.indexOf("Bone-in") === 0,
        step: "flavor", flavor: p.flavor, halves: p.halves.slice(),
        celery: p.celery, flats: p.flats, dryRub: p.dryRub,
        sauces: JSON.parse(JSON.stringify(p.sauces)),
        saucesOrder: p.saucesOrder.slice() };
    } else if (p.kind === "sandwich") {
      /* Meatball Sub reopens at the bread step (its first step);
         other sandwiches reopen at cheese, as before. An old line
         saved before the bread step carries no bread pick — it
         defaults to null (with bread, no note). */
      f = { kind: "sandwich", name: p.name, priceCents: p.priceCents,
        step: sandwichHasBreadStep(p.name) ? "bread" : "cheese",
        bread: p.bread || null,
        cheese: setFromOrder(p.cheeseOrder), cheeseOrder: p.cheeseOrder.slice(),
        veggies: setFromOrder(p.veggiesOrder), veggiesOrder: p.veggiesOrder.slice(),
        meats: setFromOrder(p.meatsOrder), meatsOrder: p.meatsOrder.slice(),
        condiments: setFromOrder(p.condimentsOrder || []),
        condimentsOrder: (p.condimentsOrder || []).slice() };
    } else if (p.kind === "pasta") {
      f = { kind: "pasta", name: p.name, priceCents: p.priceCents,
        step: "sauce", sauce: p.sauce, noodle: p.noodle,
        addins: setFromOrder(p.addinsOrder), addinsOrder: p.addinsOrder.slice() };
    } else if (p.kind === "soup") {
      /* Soup add-ons are now a single SOUP_EXTRAS list plus that
         soup's free side (Dec 4 2026). Old lines may carry
         cheese/veggie picks; keep only the ones still offered on
         THIS soup and drop the rest (they are off the menu, or
         belong to the other soup). A $0 side counts as offered —
         price alone can't tell it from a removed pick. */
      var kept = [];
      var oldPicks = (p.cheeseOrder || []).concat(p.veggiesOrder || [], p.extrasOrder || []);
      var offered = soupOptionsFor(p.name).map(function (o) { return o.name; });
      oldPicks.forEach(function (n) {
        if (offered.indexOf(n) !== -1 && kept.indexOf(n) === -1) kept.push(n);
      });
      f = { kind: "soup", name: p.name, priceCents: p.priceCents,
        step: "addons",
        extras: setFromOrder(kept), extrasOrder: kept };
    }
    if (!f) return false;
    state.editingKey = key;
    state.flow = f;
    renderFlow();
    var modal = el("flow-modal");
    if (modal) modal.hidden = false;
    return true;
  }

  /* Add a line built by a finished flow. When an edit is in
     progress (state.editingKey), take one unit out of the original
     line first — the edited line goes back in as its own line, and
     merges with an identical one if there is one (so editing a
     qty-2 line changes one unit and leaves the other alone, and
     editing with no changes leaves the qty untouched). The
     original line's notes carry over to the edited line. */
  function addFlowLine(line, payload) {
    var notes = "";
    if (state.editingKey) {
      var orig = findLine(state.editingKey);
      if (orig) {
        notes = orig.notes || "";
        orig.qty -= 1;
        if (orig.qty <= 0) removeLine(state.editingKey);
      }
      state.editingKey = null;
    }
    var added = addToCart(line.name, line.size, line.priceCents,
      line.category, line.detail, line.mods, payload);
    if (notes) {
      added.notes = notes;
      added.key = lineKey(added.name, added.size, added.detail, notes);
    }
    return added;
  }

  function optBtnHTML(action, value, label, priceCents, selected) {
    var pricePart = priceCents > 0
      ? '<span class="opt-price">+' + fmt(priceCents) + "</span>" : "";
    return '<button type="button" class="opt-btn' + (selected ? " selected" : "") +
      '" data-action="' + action + '" data-value="' + esc(value) + '">' +
      '<span class="opt-label">' + esc(label) + "</span>" + pricePart + "</button>";
  }

  function footBackHTML(label) {
    return '<button type="button" class="cancel-btn flow-back" data-action="back">' +
      esc(label) + "</button>";
  }

  function footDoneHTML(label, disabled) {
    return '<button type="button" class="send-btn flow-done" data-action="done"' +
      (disabled ? " disabled" : "") + ">" + esc(label) + "</button>";
  }

  function toppingGridHTML(options, picked) {
    return '<div class="flow-grid">' + options.map(function (o) {
      return optBtnHTML("topping", o.name, o.display, o.priceCents, !!picked[o.name]);
    }).join("") + "</div>";
  }

  /* One sauce-on-the-side row: name + unit price, and a − qty +
     stepper. Sauces take multiples ($0.50 each in our data). */
  function sauceStepperHTML(o, qty) {
    return '<div class="sauce-row"><span class="sauce-name">' + esc(o.display) +
      '<span class="sauce-price">+' + fmt(o.priceCents) + " each</span></span>" +
      '<span class="sauce-stepper">' +
      '<button type="button" class="qty-btn" data-action="sauce-minus" data-value="' +
      esc(o.name) + '"' + (qty <= 0 ? " disabled" : "") + ">&minus;</button>" +
      '<span class="qty">' + qty + "</span>" +
      '<button type="button" class="qty-btn" data-action="sauce-plus" data-value="' +
      esc(o.name) + '">+</button>' +
      "</span></div>";
  }

  function renderFlow() {
    var f = state.flow;
    if (!f) return;
    var title = el("flow-title"), sub = el("flow-sub"),
        opts = el("flow-options"), foot = el("flow-foot");
    var t = "", s = "", html = "", footHTML = "";
    /* When editing a cart line, the final button saves the change
       instead of adding a second item. */
    var addLabel = state.editingKey ? "Save changes" : "Add to order";
    if (f.kind === "pizza") {
      t = f.pizzaName + " — " + (SIZE_LABELS[f.sizeKey] || f.sizeKey);
      if (f.step === "coverage") {
        if (f.isBYO) {
          s = "Whole pizza, or just one half?";
          html = '<div class="flow-grid">' +
            optBtnHTML("coverage", "whole", "Whole pizza", 0, false) +
            optBtnHTML("coverage", "left", "Left half", 0, false) +
            optBtnHTML("coverage", "right", "Right half", 0, false) +
            "</div>";
        } else {
          s = "Add extra toppings?";
          html = '<div class="flow-grid">' +
            optBtnHTML("coverage", "whole", "Whole pizza", 0, false) +
            optBtnHTML("coverage", "left", "Left half", 0, false) +
            optBtnHTML("coverage", "right", "Right half", 0, false) +
            optBtnHTML("skip-toppings", "none", "No extra toppings", 0, false) +
            "</div>";
        }
        footHTML = footBackHTML("Back");
      } else if (f.step === "sauces") {
        s = "Sauces on the side? (optional)";
        html = modOptions("pizza_sauce_side").map(function (o) {
          return sauceStepperHTML(o, f.sauces[o.name] || 0);
        }).join("");
        footHTML = footBackHTML("Back") + footDoneHTML(addLabel, false);
      } else {
        var picks = flowPicks(f);
        var options = modOptions(toppingSetKey(f.sizeKey, f.side || f.coverage));
        if (f.coverage !== "whole") {
          if (f.halfStep === 2) {
            s = "Now the " + f.side + " half \u2014 pick toppings";
          } else {
            s = "Pick toppings for the " + f.side + " half";
          }
          var split = splitHalfSet(options);
          html = '<h3 class="opt-section">Toppings</h3>' +
            toppingGridHTML(split.toppings, picks.picked) +
            '<h3 class="opt-section">Specialty half</h3>' +
            toppingGridHTML(split.specialty, picks.picked);
          var doneLabel = (f.halfStep === 1)
            ? "Next: " + otherSide(f.side) + " half"
            : addLabel;
          footHTML = footBackHTML("Back") + footDoneHTML(doneLabel, false);
        } else if (f.isBYO) {
          s = "Pick your toppings";
          html = toppingGridHTML(options, picks.picked);
          footHTML = footBackHTML("Back") + footDoneHTML(addLabel, false);
        } else {
          s = "Add extra toppings? (optional)";
          html = toppingGridHTML(options, picks.picked) +
            '<button type="button" class="flow-skip" data-action="skip-toppings">' +
            "No extra toppings</button>";
          footHTML = footBackHTML("Back") + footDoneHTML(addLabel, false);
        }
      }
    } else if (f.kind === "wings") {
      t = f.name;
      if (f.step === "flavor") {
        s = "Pick a flavor";
        html = '<div class="flow-grid">' + modOptions("wing_flavors").map(function (o) {
          return optBtnHTML("flavor", o.name, o.display, o.priceCents, false);
        }).join("") + "</div>";
        footHTML = footBackHTML("Cancel");
      } else if (f.step === "halves") {
        s = "Pick the two half flavors";
        html = '<div class="flow-grid">' + modOptions("half_half_wings").map(function (o) {
          return optBtnHTML("half", o.name, o.display, o.priceCents,
            f.halves.indexOf(o.name) !== -1);
        }).join("") + "</div>";
        footHTML = footBackHTML("Back") + footDoneHTML("Next", f.halves.length !== 2);
      } else if (f.step === "celery") {
        s = "Celery with that?";
        html = '<div class="flow-grid">' + modOptions("wing_side").map(function (o) {
          return optBtnHTML("celery", o.name, o.display, o.priceCents, false);
        }).join("") + "</div>";
        footHTML = footBackHTML("Back");
      } else {
        s = "Any extras? (optional)";
        if (f.boneIn) {
          html += '<h3 class="opt-section">Flats or drums</h3><div class="flow-grid">' +
            optBtnHTML("flats", "none", "Mixed, as they come", 0, f.flats === "none") +
            optBtnHTML("flats", "All Flats", "All Flats",
              modPrice("flats_drums", "All Flats"), f.flats === "All Flats") +
            optBtnHTML("flats", "All Drums", "All Drums", 0, f.flats === "All Drums") +
            "</div>";
        }
        html += '<h3 class="opt-section">Dry rub</h3><div class="flow-grid">' +
          optBtnHTML("dryrub", "dryrub", "Add spicy dry rub", 0, f.dryRub) + "</div>";
        html += '<h3 class="opt-section">Sauces on the side</h3>' +
          modOptions("wing_sauce_side").map(function (o) {
            return sauceStepperHTML(o, f.sauces[o.name] || 0);
          }).join("");
        footHTML = footBackHTML("Back") + footDoneHTML(addLabel, false);
      }
    } else if (f.kind === "sandwich") {
      t = f.name;
      if (f.step === "bread") {
        s = "Bread?";
        html = '<div class="flow-grid">' + SANDWICH_BREAD_OPTIONS.map(function (o) {
          return optBtnHTML("bread", o.name, o.display, o.priceCents, f.bread === o.name);
        }).join("") + "</div>";
        footHTML = footBackHTML("Back") +
          '<button type="button" class="send-btn flow-done" data-action="skip">Skip</button>';
      } else if (f.step === "cheese") {
        s = "Add or change cheese? (optional)";
        html = '<div class="flow-grid">' + modOptions("cheese").map(function (o) {
          return optBtnHTML("cheese", o.name, o.display, o.priceCents, !!f.cheese[o.name]);
        }).join("") + "</div>" +
          '<button type="button" class="flow-skip" data-action="skip-all">' +
          "No changes — add it as it comes</button>";
        footHTML = footBackHTML("Back") + footDoneHTML("Next", false);
      } else if (f.step === "veggies") {
        s = "Add veggies? (optional)";
        html = '<div class="flow-grid">' + modOptions("veggie_addons").map(function (o) {
          return optBtnHTML("veggie", o.name, o.display, o.priceCents, !!f.veggies[o.name]);
        }).join("") + "</div>";
        footHTML = footBackHTML("Back") + footDoneHTML("Next", false);
      } else if (f.step === "meats") {
        s = "Add meats? (optional)";
        html = '<div class="flow-grid">' + modOptions("meats").map(function (o) {
          return optBtnHTML("meat", o.name, o.display, o.priceCents, !!f.meats[o.name]);
        }).join("") + "</div>";
        footHTML = footBackHTML("Back") + footDoneHTML("Next", false);
      } else {
        s = "Add condiments? (optional)";
        html = '<div class="flow-grid">' + modOptions("condiments").map(function (o) {
          return optBtnHTML("condiment", o.name, o.display, o.priceCents, !!f.condiments[o.name]);
        }).join("") + "</div>";
        footHTML = footBackHTML("Back") + footDoneHTML(addLabel, false);
      }
    } else if (f.kind === "pasta") {
      t = f.name;
      if (f.step === "sauce") {
        s = "Pick a sauce";
        html = '<div class="flow-grid">' + modOptions("pasta_sauce").map(function (o) {
          return optBtnHTML("sauce-pasta", o.name, o.display, o.priceCents, f.sauce === o.name);
        }).join("") + "</div>" +
          '<button type="button" class="flow-skip" data-action="skip-all">' +
          "No changes — add it as it comes</button>";
        footHTML = footBackHTML("Back") +
          '<button type="button" class="send-btn flow-done" data-action="skip">Skip</button>';
      } else if (f.step === "noodle") {
        s = "Pick a noodle";
        html = '<div class="flow-grid">' + modOptions("pasta_noodle").map(function (o) {
          return optBtnHTML("noodle", o.name, o.display, o.priceCents, f.noodle === o.name);
        }).join("") + "</div>";
        footHTML = footBackHTML("Back") +
          '<button type="button" class="send-btn flow-done" data-action="skip">Skip</button>';
      } else {
        s = "Add-ins? (optional)";
        html = '<div class="flow-grid">' + modOptions("pasta_addins").map(function (o) {
          return optBtnHTML("addin", o.name, o.display, o.priceCents, !!f.addins[o.name]);
        }).join("") + "</div>";
        footHTML = footBackHTML("Back") + footDoneHTML(addLabel, false);
      }
    } else if (f.kind === "soup") {
      t = f.name;
      s = "Add to your soup? (optional)";
      html = '<h3 class="opt-section">Extras</h3><div class="flow-grid">' +
        soupOptionsFor(f.name).map(function (o) {
          return optBtnHTML("extra", o.name, o.display, o.priceCents, !!f.extras[o.name]);
        }).join("") + "</div>" +
        '<button type="button" class="flow-skip" data-action="skip-all">' +
        "No changes — add it as it comes</button>";
      footHTML = footBackHTML("Back") + footDoneHTML(addLabel, false);
    }
    if (title) title.textContent = t;
    if (sub) sub.textContent = s;
    if (opts) opts.innerHTML = html;
    if (foot) foot.innerHTML = footHTML;
  }

  /* Toggle one option in a multi-pick step's pick set + tap order. */
  function togglePick(picked, pickedOrder, value) {
    if (picked[value]) {
      delete picked[value];
      var i = pickedOrder.indexOf(value);
      if (i !== -1) pickedOrder.splice(i, 1);
    } else {
      picked[value] = true;
      pickedOrder.push(value);
    }
  }

  function flowPick(action, value) {
    var f = state.flow;
    if (!f) return;
    if (action === "coverage") {
      f.coverage = value;
      f.step = "toppings";
      if (value === "left" || value === "right") {
        f.side = value;
        f.halfStep = 1;
      } else {
        f.side = null;
      }
      renderFlow();
    } else if (action === "topping") {
      var p = flowPicks(f);
      if (p.picked[value]) {
        delete p.picked[value];
        p.pickedOrder = p.pickedOrder.filter(function (n) { return n !== value; });
      } else {
        p.picked[value] = true;
        p.pickedOrder.push(value);
      }
      renderFlow();
    } else if (action === "skip-toppings") {
      /* plain pizza, no toppings — clear any picks made, then offer
         sauces like every other pizza */
      f.coverage = "whole";
      f.picked = {};
      f.pickedOrder = [];
      f.step = "sauces";
      renderFlow();
    } else if (action === "flavor") {
      f.flavor = value;
      f.step = (value === HALF_HALF_FLAVOR) ? "halves" : "celery";
      renderFlow();
    } else if (action === "half") {
      var i = f.halves.indexOf(value);
      if (i !== -1) f.halves.splice(i, 1);
      else if (f.halves.length < 2) f.halves.push(value);
      renderFlow();
    } else if (action === "celery") {
      f.celery = value;
      f.step = "extras";
      renderFlow();
    } else if (action === "flats") {
      f.flats = value;
      renderFlow();
    } else if (action === "dryrub") {
      f.dryRub = !f.dryRub;
      renderFlow();
    } else if (action === "sauce-plus") {
      /* sauces on the side take multiples: name -> qty, tap order kept */
      if (!f.sauces[value]) { f.sauces[value] = 0; f.saucesOrder.push(value); }
      f.sauces[value] += 1;
      renderFlow();
    } else if (action === "sauce-minus") {
      if (f.sauces[value]) {
        f.sauces[value] -= 1;
        if (f.sauces[value] === 0) {
          delete f.sauces[value];
          f.saucesOrder = f.saucesOrder.filter(function (n) { return n !== value; });
        }
      }
      renderFlow();
    } else if (action === "bread") {
      /* Meatball Sub only: single-pick, advances to cheese on tap */
      f.bread = value;
      f.step = "cheese";
      renderFlow();
    } else if (action === "cheese") {
      /* only flows with a cheese step carry f.cheese (sandwiches,
         pasta) — a soup flow has none, so a stray pick is a no-op */
      if (f.cheese) { togglePick(f.cheese, f.cheeseOrder, value); renderFlow(); }
    } else if (action === "veggie") {
      /* same guard as cheese: soup flows have no veggie pick set */
      if (f.veggies) { togglePick(f.veggies, f.veggiesOrder, value); renderFlow(); }
    } else if (action === "extra") {
      /* soup add-ons: our custom SOUP_EXTRAS list (Onions, Cheddar,
         Mozzarella/Provolone, Sour Cream) plus that soup's free
         side — except Clam Chowder, which is Oyster Crackers only
         (Vince, Dec 4 2026) */
      if (f.extras) { togglePick(f.extras, f.extrasOrder, value); renderFlow(); }
    } else if (action === "meat") {
      togglePick(f.meats, f.meatsOrder, value);
      renderFlow();
    } else if (action === "condiment") {
      /* Dry is mutually exclusive with the sauces: picking Dry
         clears any picked sauce, and picking a sauce clears Dry.
         Dry is a $0 condiment, so it flows through buildSandwichLine
         and shows as "+ Dry" on the ticket. */
      if (value === "Dry") {
        if (f.condiments["Dry"]) {
          togglePick(f.condiments, f.condimentsOrder, "Dry");
        } else {
          Object.keys(f.condiments).forEach(function (k) { delete f.condiments[k]; });
          f.condimentsOrder.length = 0;
          f.condiments["Dry"] = true;
          f.condimentsOrder.push("Dry");
        }
      } else {
        if (f.condiments["Dry"]) togglePick(f.condiments, f.condimentsOrder, "Dry");
        togglePick(f.condiments, f.condimentsOrder, value);
      }
      renderFlow();
    } else if (action === "sauce-pasta") {
      f.sauce = value;
      f.step = "noodle";
      renderFlow();
    } else if (action === "noodle") {
      f.noodle = value;
      f.step = "addins";
      renderFlow();
    } else if (action === "addin") {
      togglePick(f.addins, f.addinsOrder, value);
      renderFlow();
    } else if (action === "skip") {
      if (f.kind === "pasta" && f.step === "sauce") { f.step = "noodle"; renderFlow(); }
      else if (f.kind === "pasta" && f.step === "noodle") { f.step = "addins"; renderFlow(); }
      /* Meatball Sub bread step: skip = keep it as it comes (with
         bread, no bread note) */
      else if (f.kind === "sandwich" && f.step === "bread") { f.step = "cheese"; renderFlow(); }
    } else if (action === "skip-all") {
      if (f.kind === "sandwich") finishSandwichFlow();
      else if (f.kind === "pasta") finishPastaFlow();
      else if (f.kind === "soup") finishSoupFlow();
    }
  }

  function flowBack() {
    var f = state.flow;
    if (!f) return;
    if (f.kind === "pizza") {
      if (f.step === "sauces") {
        /* back to toppings; side/halfStep are untouched, so a half
           flow returns to the second half's picker with picks kept */
        f.step = "toppings";
        renderFlow();
      } else if (f.step === "toppings" && f.coverage !== "whole" && f.halfStep === 2) {
        /* back to the first half; each half's picks are kept per side */
        f.side = f.coverage;
        f.halfStep = 1;
        renderFlow();
      } else if (f.step === "toppings") {
        f.step = "coverage";
        renderFlow();
      } else {
        var name = f.pizzaName;
        var editing = !!state.editingKey;
        closeFlow();
        /* an edit backs out to the order, not to the size picker —
           the size is fixed when editing */
        if (!editing) openSizePicker(name);
      }
    } else if (f.kind === "wings") {
      if (f.step === "flavor") closeFlow();
      else if (f.step === "halves") { f.step = "flavor"; renderFlow(); }
      else if (f.step === "celery") {
        f.step = (f.flavor === HALF_HALF_FLAVOR) ? "halves" : "flavor";
        renderFlow();
      } else { f.step = "celery"; renderFlow(); }
    } else if (f.kind === "sandwich") {
      if (f.step === "bread") closeFlow();
      else if (f.step === "cheese") {
        if (sandwichHasBreadStep(f.name)) { f.step = "bread"; renderFlow(); }
        else closeFlow();
      }
      else if (f.step === "veggies") { f.step = "cheese"; renderFlow(); }
      else if (f.step === "meats") { f.step = "veggies"; renderFlow(); }
      else { f.step = "meats"; renderFlow(); }
    } else if (f.kind === "pasta") {
      if (f.step === "sauce") closeFlow();
      else if (f.step === "noodle") { f.step = "sauce"; renderFlow(); }
      else { f.step = "noodle"; renderFlow(); }
    } else if (f.kind === "soup") {
      closeFlow();
    }
  }

  function flowDone() {
    var f = state.flow;
    if (!f) return;
    if (f.kind === "pizza" && f.step === "toppings") {
      if (f.coverage !== "whole" && f.halfStep === 1) {
        /* first half done — offer the other half next */
        f.side = otherSide(f.side);
        f.halfStep = 2;
        renderFlow();
      } else {
        f.step = "sauces";
        renderFlow();
      }
    } else if (f.kind === "pizza" && f.step === "sauces") {
      finishPizzaFlow();
    }
    else if (f.kind === "wings" && f.step === "halves") {
      if (f.halves.length === 2) { f.step = "celery"; renderFlow(); }
    } else if (f.kind === "wings" && f.step === "extras") finishWingFlow();
    else if (f.kind === "sandwich" && f.step === "cheese") { f.step = "veggies"; renderFlow(); }
    else if (f.kind === "sandwich" && f.step === "veggies") { f.step = "meats"; renderFlow(); }
    else if (f.kind === "sandwich" && f.step === "meats") { f.step = "condiments"; renderFlow(); }
    else if (f.kind === "sandwich" && f.step === "condiments") finishSandwichFlow();
    else if (f.kind === "pasta" && f.step === "addins") finishPastaFlow();
    else if (f.kind === "soup" && f.step === "addons") finishSoupFlow();
  }

  function finishPizzaFlow() {
    var f = state.flow;
    if (!f) return;
    var sauceQtys = f.saucesOrder.map(function (n) { return [n, f.sauces[n]]; });
    var line;
    if (f.coverage === "left" || f.coverage === "right") {
      line = buildHalfHalfLine(f.pizzaName, f.sizeKey,
        f.picksBySide.left.pickedOrder, f.picksBySide.right.pickedOrder, sauceQtys);
    } else {
      line = buildPizzaLine(f.pizzaName, f.sizeKey, f.coverage, f.pickedOrder, sauceQtys);
    }
    if (line) addFlowLine(line, flowPayload(f));
    closeFlow();
    renderCart();
  }

  function finishWingFlow() {
    var f = state.flow;
    if (!f) return;
    var sauceQtys = f.saucesOrder.map(function (n) { return [n, f.sauces[n]]; });
    var line = buildWingLine(f.name, f.priceCents, f.flavor, f.halves, f.celery,
      f.flats, f.dryRub, sauceQtys);
    if (line) addFlowLine(line, flowPayload(f));
    closeFlow();
    renderCart();
  }

  function finishSandwichFlow() {
    var f = state.flow;
    if (!f) return;
    var line = buildSandwichLine(f.name, f.priceCents,
      f.cheeseOrder, f.veggiesOrder, f.meatsOrder, f.condimentsOrder, f.bread);
    if (line) addFlowLine(line, flowPayload(f));
    closeFlow();
    renderCart();
  }

  function finishPastaFlow() {
    var f = state.flow;
    if (!f) return;
    var line = buildPastaLine(f.name, f.priceCents, f.sauce, f.noodle, f.addinsOrder);
    if (line) addFlowLine(line, flowPayload(f));
    closeFlow();
    renderCart();
  }

  function finishSoupFlow() {
    var f = state.flow;
    if (!f) return;
    var line = buildSoupLine(f.name, f.priceCents, f.extrasOrder);
    if (line) addFlowLine(line, flowPayload(f));
    closeFlow();
    renderCart();
  }

  function onFlowClick(e) {
    var btn = closestBtn(e.target, "data-action");
    if (!btn) return;
    var action = btn.getAttribute("data-action");
    if (action === "back") { flowBack(); return; }
    if (action === "done") { flowDone(); return; }
    flowPick(action, btn.getAttribute("data-value"));
  }

  function showConfirm(order) {
    var n = el("confirm-number"), t = el("confirm-total"), m = el("confirm-modal");
    if (n) n.textContent = "#" + order.number;
    if (t) t.textContent = fmt(order.totalCents);
    if (m) m.hidden = false;
  }

  function hideConfirm() {
    var m = el("confirm-modal");
    if (m) m.hidden = true;
  }

  function renderAll() {
    renderTabs();
    renderGrid();
    renderCart();
    renderTypeButtons();
    renderOrdersCount();
    renderEmployeeChip();
  }

  /* ---------------- events ---------------- */
  function closestBtn(target, attr) {
    var t = target;
    while (t) {
      if (t.getAttribute && t.getAttribute(attr) !== null) return t;
      t = t.parentElement || t.parentNode;
      if (t && t.nodeType !== 1) return null;
    }
    return null;
  }

  function onTabsClick(e) {
    var btn = closestBtn(e.target, "data-tab");
    if (!btn) return;
    state.tab = btn.getAttribute("data-tab");
    state.drinkGroup = null;   /* Drinks reopens on All */
    renderTabs();
    renderGrid();
  }

  function onGridClick(e) {
    var pizzaBtn = closestBtn(e.target, "data-pizza");
    if (pizzaBtn) { openSizePicker(pizzaBtn.getAttribute("data-pizza")); return; }
    var itemBtn = closestBtn(e.target, "data-name");
    if (itemBtn) {
      var cat = itemBtn.getAttribute("data-cat");
      var price = toCents(parseFloat(itemBtn.getAttribute("data-price")));
      if (cat === "wings" && MODS) {
        startWingFlow(itemBtn.getAttribute("data-name"), price);
      } else if (cat === "sandwiches" && MODS) {
        startSandwichFlow(itemBtn.getAttribute("data-name"), price);
      } else if (cat === "pasta" && MODS) {
        startPastaFlow(itemBtn.getAttribute("data-name"), price);
      } else if (cat === "soups" && MODS) {
        startSoupFlow(itemBtn.getAttribute("data-name"), price);
      } else {
        addToCart(itemBtn.getAttribute("data-name"), "", price, cat);
        renderCart();
      }
    }
  }

  function onJumpClick(e) {
    var chip = closestBtn(e.target, "data-group");
    if (!chip) return;
    /* Filter the screen to that group instead of scrolling to it:
       tapping "Cans" swaps the whole grid to cans, and the chips
       stay at the top for a quick tap back to Draft. */
    var g = chip.getAttribute("data-group");
    state.drinkGroup = (g === "all") ? null : parseInt(g, 10);
    renderGrid();
    if (typeof window !== "undefined" && window.scrollTo) window.scrollTo(0, 0);
  }

  function onCartClick(e) {
    var qtyBtn = closestBtn(e.target, "data-qty");
    if (qtyBtn) {
      changeQty(qtyBtn.getAttribute("data-key"), parseInt(qtyBtn.getAttribute("data-qty"), 10));
      renderCart();
      return;
    }
    var rmBtn = closestBtn(e.target, "data-remove");
    if (rmBtn) { removeLine(rmBtn.getAttribute("data-remove")); renderCart(); return; }
    /* Tap the item (or its Edit button) to change it: reopen its
       modifier flow with the same picks. Qty, Remove and Notes
       are checked first, so they keep working as before. */
    var editEl = closestBtn(e.target, "data-edit");
    if (editEl) { startEditFlow(editEl.getAttribute("data-edit")); }
  }

  function onCartInput(e) {
    var input = e.target;
    if (input && input.getAttribute && input.getAttribute("data-notes") !== null) {
      setLineNotes(input.getAttribute("data-notes"), input.value);
    }
  }

  /* Saved orders are real customer orders, so removing one asks
     once ("Remove this order?") before deleting. */
  function onOrdersClick(e) {
    var printBtn = closestBtn(e.target, "data-print-receipt");
    if (printBtn) {
      var pnum = parseInt(printBtn.getAttribute("data-print-receipt"), 10);
      if (isNaN(pnum)) return;
      var porder = loadOrders().filter(function (o) { return o.number === pnum; })[0];
      if (porder) printReceipt(porder);
      return;
    }
    var rmBtn = closestBtn(e.target, "data-remove-order");
    if (!rmBtn) return;
    var number = parseInt(rmBtn.getAttribute("data-remove-order"), 10);
    if (isNaN(number)) return;
    var ok = (typeof window !== "undefined" && typeof window.confirm === "function")
      ? window.confirm("Remove this order?")
      : true;
    if (!ok) return;
    removeOrder(number);
    var list = el("orders-list");
    if (list) list.innerHTML = ordersHTML();
    renderOrdersCount();
  }

  function onTypeClick(e) {
    var btn = closestBtn(e.target, "data-type");
    if (!btn) return;
    state.orderType = btn.getAttribute("data-type");
    renderTypeButtons();
  }

  function onPayClick(e) {
    var btn = closestBtn(e.target, "data-pay");
    if (!btn) return;
    state.payMethod = btn.getAttribute("data-pay");
    renderCart();   // re-totals with (or without) the cash discount
  }

  function onSizeOptionsClick(e) {
    var btn = closestBtn(e.target, "data-size");
    if (!btn || !state.pendingPizza) return;
    var sizeKey = btn.getAttribute("data-size");
    var pizzaName = state.pendingPizza.name;
    closeSizePicker();
    if (MODS) {
      startPizzaFlow(pizzaName, sizeKey);
    } else {
      /* modifiers.js missing — fall back to a plain pizza */
      addPizza(pizzaName, sizeKey);
      renderCart();
    }
  }

  function onSend() {
    var order = sendOrder();
    if (!order) return;
    var input = el("table-input");
    if (input) input.value = "";
    renderCart();
    renderOrdersCount();
    showConfirm(order);
  }

  function init() {
    if (typeof document === "undefined") return;
    /* Restore the logged-in employee (name only, never a code) so a
       reload mid-shift does not log anyone out. */
    state.employee = lsGet(EMPLOYEE_KEY) || null;
    var tabs = el("tabs"), grid = el("grid"), jump = el("drink-jump"),
        cart = el("cart-lines"), typeWrap = el("order-type"),
        payWrap = el("pay-method"),
        tableInput = el("table-input"), send = el("send-btn"),
        clear = el("clear-btn"), ordersBtn = el("orders-btn"),
        back = el("back-btn"), sizeOpts = el("size-options"),
        sizeCancel = el("size-cancel"), confirmDone = el("confirm-done"),
        confirmPrint = el("confirm-print"),
        sizeModal = el("size-modal"), confirmModal = el("confirm-modal"),
        flowModal = el("flow-modal"), ordersList = el("orders-list"),
        reportsBtn = el("reports-btn"), reportsBack = el("reports-back-btn"),
        reportsBody = el("reports-body"),
        pinKeys = el("pin-keys"), pinCancelBtn = el("pin-cancel"),
        pinModal = el("pin-modal"), pinMgrBtn = el("pin-manager-setup"),
        employeeChip = el("employee-chip"),
        setupModal = el("employee-setup-modal"),
        setupSave = el("employee-setup-save"),
        setupCancel = el("employee-setup-cancel");

    if (tabs) tabs.addEventListener("click", onTabsClick);
    if (grid) grid.addEventListener("click", onGridClick);
    if (jump) jump.addEventListener("click", onJumpClick);
    if (cart) {
      cart.addEventListener("click", onCartClick);
      cart.addEventListener("input", onCartInput);
    }
    if (ordersList) ordersList.addEventListener("click", onOrdersClick);
    if (typeWrap) typeWrap.addEventListener("click", onTypeClick);
    if (payWrap) payWrap.addEventListener("click", onPayClick);
    if (tableInput) {
      tableInput.addEventListener("input", function () { state.tableName = tableInput.value; });
    }
    if (send) send.addEventListener("click", onSend);
    if (clear) clear.addEventListener("click", function () { clearCart(); renderCart(); });
    if (ordersBtn) ordersBtn.addEventListener("click", function () { showView("orders"); });
    if (back) back.addEventListener("click", function () { showView("order"); });
    if (reportsBtn) reportsBtn.addEventListener("click", function () { showView("reports"); });
    if (reportsBack) reportsBack.addEventListener("click", function () { showView("order"); });
    if (reportsBody) reportsBody.addEventListener("click", onReportsClick);
    if (pinKeys) pinKeys.addEventListener("click", onPinClick);
    if (pinCancelBtn) pinCancelBtn.addEventListener("click", pinCancel);
    if (pinModal) pinModal.addEventListener("click", function (e) {
      if (e.target === pinModal) {
        /* Hard lock: tapping the dark area around the employee
           login pad does nothing while nobody is logged in — the
           only way past is a valid code. (For Reports, or while
           someone is logged in, a backdrop tap still cancels.) */
        if (state.pin && state.pin.mode === "employee" && !state.employee) return;
        pinCancel();
      }
    });
    if (sizeOpts) sizeOpts.addEventListener("click", onSizeOptionsClick);
    if (sizeCancel) sizeCancel.addEventListener("click", closeSizePicker);
    if (confirmDone) confirmDone.addEventListener("click", hideConfirm);
    if (confirmPrint) confirmPrint.addEventListener("click", function () {
      printReceipt(state.lastOrder);
    });
    if (employeeChip) employeeChip.addEventListener("click", function () {
      /* Tap the chip to log in (or switch): the PIN pad asks for a
         code, and the code identifies the person. If no codes are
         set yet, login is impossible — open the setup instead. */
      if (!employeeCodesSet()) openEmployeeSetup();
      else openPinPad("employee");
    });
    if (pinMgrBtn) pinMgrBtn.addEventListener("click", function () {
      closePinPad();
      openEmployeeSetup();
    });
    if (setupSave) setupSave.addEventListener("click", saveEmployeeSetupFromInputs);
    if (setupCancel) setupCancel.addEventListener("click", function () {
      /* Hard lock: on first run (no codes set yet) the setup cannot
         be cancelled — the POS must not open with no login at all.
         Once codes are set, Cancel just closes the setup. */
      if (!employeeCodesSet()) return;
      closeEmployeeSetup();
    });
    if (setupModal) setupModal.addEventListener("click", function (e) {
      if (e.target === setupModal) {
        if (!employeeCodesSet()) return;
        closeEmployeeSetup();
      }
    });
    /* Any tap or keypress is activity: it resets the auto-logout
       timer. (Bound on the document so taps on modals count too.) */
    if (typeof document.addEventListener === "function") {
      document.addEventListener("pointerdown", noteEmployeeActivity);
      document.addEventListener("keydown", noteEmployeeActivity);
    }
    if (sizeModal) sizeModal.addEventListener("click", function (e) {
      if (e.target === sizeModal) closeSizePicker();
    });
    if (confirmModal) confirmModal.addEventListener("click", function (e) {
      if (e.target === confirmModal) hideConfirm();
    });
    if (flowModal) flowModal.addEventListener("click", function (e) {
      if (e.target === flowModal) { closeFlow(); return; }
      onFlowClick(e);
    });
    renderAll();
    /* Hard lock (Vince, Dec 4 2026): the POS requires a login.
       First run, no codes set yet — Vince must set the four codes
       before anyone can log in, and the setup cannot be skipped.
       Otherwise, if nobody is logged in, the login pad shows and
       cannot be dismissed (no Cancel, no backdrop tap, no Manager
       setup) — the only way past is a valid 4-digit code. The POS
       behind the pad is unreachable until someone logs in. */
    if (!employeeCodesSet()) openEmployeeSetup();
    else if (!state.employee) openPinPad("employee");
    else resetEmployeeIdleTimer();
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init);
    } else {
      init();
    }
  }

  /* ---------------- test / debug API ---------------- */
  var api = {
    state: state, TAX_RATE: TAX_RATE, CASH_DISCOUNT_RATE: CASH_DISCOUNT_RATE,
    SIZE_LABELS: SIZE_LABELS,
    toCents: toCents, fmt: fmt, esc: esc,
    categoryById: categoryById, pizzaByName: pizzaByName,
    displayName: displayName, modSet: modSet, modOptions: modOptions,
    modPrice: modPrice, toppingSetKey: toppingSetKey, splitHalfSet: splitHalfSet,
    SOUP_EXTRAS: SOUP_EXTRAS, SOUP_SIDES: SOUP_SIDES,
    soupOptionsFor: soupOptionsFor, soupExtraPrice: soupExtraPrice,
    buildPizzaLine: buildPizzaLine, buildHalfHalfLine: buildHalfHalfLine,
    buildWingLine: buildWingLine,
    buildSandwichLine: buildSandwichLine, buildPastaLine: buildPastaLine,
    buildSoupLine: buildSoupLine,
    addToCart: addToCart, addPizza: addPizza,
    changeQty: changeQty, removeLine: removeLine,
    setLineNotes: setLineNotes, clearCart: clearCart,
    cartTotals: cartTotals, sendOrder: sendOrder,
    loadOrders: loadOrders, saveOrders: saveOrders, todaysOrders: todaysOrders,
    removeOrder: removeOrder,
    WORKER_URL: WORKER_URL, BACKUP_PENDING_KEY: BACKUP_PENDING_KEY,
    kdsCategory: kdsCategory, backupPayload: backupPayload,
    postBackup: postBackup, queuePendingBackup: queuePendingBackup,
    loadPendingBackup: loadPendingBackup, flushPendingBackup: flushPendingBackup,
    reportOrders: reportOrders, orderGross: orderGross,
    categoryForItem: categoryForItem, computeReport: computeReport,
    reportsHTML: reportsHTML, renderReports: renderReports,
    REPORTS_PIN_KEY: REPORTS_PIN_KEY,
    pinIsSet: pinIsSet, setReportsPin: setPin,
    openReports: openReports, openPinPad: openPinPad, closePinPad: closePinPad,
    pinPress: pinPress, pinBackspace: pinBackspace, pinCancel: pinCancel,
    changePin: changePin, lockReports: lockReports,
    EMPLOYEE_NAMES: EMPLOYEE_NAMES, EMPLOYEE_KEY: EMPLOYEE_KEY,
    EMPLOYEE_CODES_KEY: EMPLOYEE_CODES_KEY,
    EMPLOYEE_IDLE_TIMEOUT_MS: EMPLOYEE_IDLE_TIMEOUT_MS,
    loadEmployeeCodes: loadEmployeeCodes, employeeCodesSet: employeeCodesSet,
    saveEmployeeCodes: saveEmployeeCodes, clearEmployeeCodes: clearEmployeeCodes,
    employeeLoginByCode: employeeLoginByCode,
    setEmployee: setEmployee, clearEmployee: clearEmployee,
    renderEmployeeChip: renderEmployeeChip,
    employeeSetupHTML: employeeSetupHTML,
    openEmployeeSetup: openEmployeeSetup, closeEmployeeSetup: closeEmployeeSetup,
    saveEmployeeSetupFromInputs: saveEmployeeSetupFromInputs,
    resetEmployeeIdleTimer: resetEmployeeIdleTimer,
    clearEmployeeIdleTimer: clearEmployeeIdleTimer,
    employeeIdleLogout: employeeIdleLogout,
    noteEmployeeActivity: noteEmployeeActivity,
    receiptWhen: receiptWhen, receiptModPrefixes: receiptModPrefixes,
    receiptModsLine: receiptModsLine, receiptItemHTML: receiptItemHTML,
    receiptHTML: receiptHTML, printReceipt: printReceipt,
    nextOrderNumber: nextOrderNumber,
    tabsHTML: tabsHTML, gridHTML: gridHTML, drinkJumpHTML: drinkJumpHTML,
    cartLinesHTML: cartLinesHTML, ordersHTML: ordersHTML,
    renderAll: renderAll, showView: showView,
    openSizePicker: openSizePicker, closeSizePicker: closeSizePicker,
    startPizzaFlow: startPizzaFlow, startWingFlow: startWingFlow,
    startSandwichFlow: startSandwichFlow, startPastaFlow: startPastaFlow,
    startSoupFlow: startSoupFlow, startEditFlow: startEditFlow,
    closeFlow: closeFlow, renderFlow: renderFlow,
    flowPick: flowPick, flowBack: flowBack, flowDone: flowDone,
    finishPizzaFlow: finishPizzaFlow, finishWingFlow: finishWingFlow,
    finishSandwichFlow: finishSandwichFlow, finishPastaFlow: finishPastaFlow,
    finishSoupFlow: finishSoupFlow,
    HALF_HALF_FLAVOR: HALF_HALF_FLAVOR
  };
  if (typeof window !== "undefined") window.POS = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
