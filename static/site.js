// 画像をクリックすると拡大表示（ライトボックス）。← → キーで前後、Esc で閉じる。
(() => {
  const images = Array.from(document.querySelectorAll(".prose figure img"));
  if (!images.length) return;

  const box = document.createElement("div");
  box.className = "lightbox";
  box.hidden = true;
  box.innerHTML = '<button class="lightbox-close" aria-label="閉じる">&times;</button>' +
                  '<img alt=""><p class="lightbox-caption"></p>';
  document.body.appendChild(box);
  const big = box.querySelector("img");
  const caption = box.querySelector(".lightbox-caption");
  let current = 0;

  const show = (i) => {
    current = (i + images.length) % images.length;
    const img = images[current];
    const cap = img.closest("figure")?.querySelector("figcaption");
    big.src = img.currentSrc || img.src;
    big.alt = img.alt;
    caption.textContent = cap ? cap.textContent : "";
    box.hidden = false;
    document.body.classList.add("no-scroll");
  };
  const hide = () => {
    box.hidden = true;
    document.body.classList.remove("no-scroll");
  };

  images.forEach((img, i) => img.addEventListener("click", () => show(i)));
  box.addEventListener("click", (e) => { if (e.target !== big) hide(); });
  document.addEventListener("keydown", (e) => {
    if (box.hidden) return;
    if (e.key === "Escape") hide();
    if (e.key === "ArrowRight") show(current + 1);
    if (e.key === "ArrowLeft") show(current - 1);
  });
})();
