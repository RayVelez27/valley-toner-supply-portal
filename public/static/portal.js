// Valley Toner Supply portal: cart, quantity steppers, reorder, and list filtering.
// The cart lives in localStorage. Prices here are for display only; the server reprices at checkout.
(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
  const MAX_QTY = 999;
  const clampQty = (n) => Math.min(Math.max(parseInt(n, 10) || 1, 1), MAX_QTY);

  // ---------- list filter (supplies + admin prices) ----------
  $$("[data-filter]").forEach((input) => {
    const selector = input.dataset.filter;
    const empty = $("[data-filter-empty]");
    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      let shown = 0;
      $$(selector).forEach((el) => {
        const match = !q || (el.dataset.search || "").includes(q);
        el.hidden = !match;
        if (match) shown++;
      });
      if (empty) empty.hidden = shown > 0;
    });
  });

  // ---------- quantity steppers ----------
  document.addEventListener("click", (e) => {
    const step = e.target.closest("[data-step]");
    if (!step) return;
    const input = $("input", step.closest(".qty"));
    input.value = clampQty(Number(input.value) + Number(step.dataset.step));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  document.addEventListener("change", (e) => {
    if (e.target.matches(".qty input")) e.target.value = clampQty(e.target.value.replace(/\D/g, ""));
  });

  const drawer = $("#cart");
  if (!drawer) return; // admin pages: no cart

  // ---------- cart state ----------
  const KEY = `vts-cart-${document.body.dataset.user}`;
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } };
  let cart = load();
  const save = () => { localStorage.setItem(KEY, JSON.stringify(cart)); render(); };

  function add(item, qty) {
    const line = cart.find((l) => l.id === item.id);
    if (line) line.qty = clampQty(line.qty + qty);
    else cart.push({ id: item.id, name: item.name, sku: item.sku, price: item.price, qty: clampQty(qty) });
    save();
  }

  window.addEventListener("storage", (e) => { if (e.key === KEY) { cart = load(); render(); } });

  // ---------- rendering ----------
  const svg = (paths, size = 15) =>
    `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const ICON_MINUS = svg('<path d="M5 12h14"/>');
  const ICON_PLUS = svg('<path d="M5 12h14"/><path d="M12 5v14"/>');
  const ICON_TRASH = svg('<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>', 14);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function render() {
    const count = cart.reduce((n, l) => n + l.qty, 0);
    const subtotal = cart.reduce((n, l) => n + l.qty * Number(l.price), 0);

    $$("[data-cart-count]").forEach((el) => { el.textContent = count; el.hidden = count === 0; });
    $("[data-cart-summary]").textContent = count ? `${count} ${count === 1 ? "item" : "items"}` : "Nothing in your cart yet";
    $("[data-cart-empty]").hidden = cart.length > 0;
    $("[data-checkout]").hidden = cart.length === 0;
    $("[data-cart-subtotal]").textContent = usd.format(subtotal);
    $("[data-cart-input]").value = JSON.stringify(cart.map(({ id, qty }) => ({ id, qty })));

    $("[data-cart-lines]").innerHTML = cart.map((l) => `
      <li data-line="${l.id}">
        <div class="line-top">
          <div><strong>${esc(l.name)}</strong><small>${esc(l.sku || "No SKU")} &middot; ${usd.format(l.price)} ea</small></div>
          <span class="tabular"><strong>${usd.format(l.qty * Number(l.price))}</strong></span>
        </div>
        <div class="line-bottom">
          <div class="qty">
            <button type="button" data-step="-1" aria-label="Decrease quantity">${ICON_MINUS}</button>
            <input inputmode="numeric" value="${l.qty}" aria-label="Quantity of ${esc(l.name)}">
            <button type="button" data-step="1" aria-label="Increase quantity">${ICON_PLUS}</button>
          </div>
          <button type="button" class="link-btn" data-remove>${ICON_TRASH} Remove</button>
        </div>
      </li>`).join("");

    $$(".card[data-product]").forEach((card) => {
      const id = JSON.parse(card.dataset.product).id;
      const line = cart.find((l) => l.id === id);
      const badge = $("[data-in-cart]", card);
      badge.hidden = !line;
      if (line) $("span", badge).textContent = line.qty;
    });
  }

  // Quantity edits and removals inside the drawer.
  $("[data-cart-lines]").addEventListener("change", (e) => {
    const li = e.target.closest("[data-line]");
    if (!li || !e.target.matches("input")) return;
    const line = cart.find((l) => l.id === Number(li.dataset.line));
    if (line) { line.qty = clampQty(e.target.value); save(); }
  });
  $("[data-cart-lines]").addEventListener("click", (e) => {
    if (!e.target.closest("[data-remove]")) return;
    const id = Number(e.target.closest("[data-line]").dataset.line);
    cart = cart.filter((l) => l.id !== id);
    save();
  });

  // ---------- toast ----------
  const toast = $("[data-toast]");
  let toastTimer;
  function notify(title, body) {
    $("[data-toast-title]", toast).textContent = title;
    $("[data-toast-body]", toast).textContent = body;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 3500);
  }

  // ---------- actions ----------
  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-open-cart]")) { toast.hidden = true; drawer.showModal(); return; }
    if (e.target.closest("[data-close-cart]")) { drawer.close(); return; }

    const addBtn = e.target.closest("[data-add]");
    if (addBtn) {
      const card = addBtn.closest("[data-product]");
      const item = JSON.parse(card.dataset.product);
      const qty = clampQty($("[data-qty]", card).value);
      add(item, qty);
      notify(`Added ${qty} × ${item.name}`, ` ${usd.format(qty * Number(item.price))} at your price`);
      return;
    }

    const reorder = e.target.closest("[data-reorder]");
    if (reorder) {
      const items = JSON.parse(reorder.dataset.reorder);
      items.forEach((it) => add(it, it.qty));
      const n = items.reduce((s, it) => s + it.qty, 0);
      notify(`Added ${n} ${n === 1 ? "item" : "items"} to your cart`, " At today's prices");
    }
  });
  drawer.addEventListener("click", (e) => { if (e.target === drawer) drawer.close(); }); // backdrop click

  $("[data-checkout]").addEventListener("submit", (e) => {
    const btn = $("button[type=submit]", e.target);
    btn.disabled = true;
    btn.textContent = "Opening secure checkout…";
  });
  // Re-enable the button if the user comes back with the browser's back button.
  window.addEventListener("pageshow", () => {
    const btn = $("[data-checkout] button[type=submit]");
    if (btn && btn.disabled) location.reload();
  });

  // Paid order confirmation page: the cart has been ordered, so clear it.
  if ($("[data-clear-cart]")) { cart = []; save(); }

  render();
})();
