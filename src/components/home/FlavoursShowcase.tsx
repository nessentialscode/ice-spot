"use client";

import React, { useEffect, useRef, useState, useCallback } from "react";
import Image from "next/image";
import { MENU_CATEGORIES, MENU_PRODUCTS, type MenuCategory, type MenuProduct } from "@/lib/data/menu-products";
import { useOrderModal } from "@/context/OrderModalContext";

export default function FlavoursShowcase() {
  const [category, setCategory] = useState<MenuCategory>("Milk Candy");
  const products = MENU_PRODUCTS.filter((product) => product.category === category);
  return (
    <section className="flavours-showcase-section menu-showcase" id="flavours">
      <header className="showcase-header">
        <h2 className="showcase-title">Flavours</h2>
        <p className="showcase-subtitle">Swipe or use the arrows to explore the menu.</p>
        <div className="menu-category-switch" role="group" aria-label="Candy category">
          {MENU_CATEGORIES.map((option) => (
            <button key={option} type="button" aria-pressed={option === category} onClick={() => setCategory(option)}>
              {option}
            </button>
          ))}
        </div>
      </header>
      <MenuCarousel key={category} products={products} />
    </section>
  );
}

function MenuCarousel({ products }: { products: MenuProduct[] }) {
  const { openOrderModal } = useOrderModal();
  const [activeIdx, setActiveIdx] = useState(2); // Start at Alphonso Mango (index 2)

  const viewportRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef<(HTMLDivElement | null)[]>([]);

  // Physics animation state refs
  const currentPosRef = useRef(2);
  const targetPosRef = useRef(2);
  const isDraggingRef = useRef(false);
  const hasMovedRef = useRef(false);
  const startXRef = useRef(0);
  const startYRef = useRef(0);
  const startPosRef = useRef(2);
  const lastXRef = useRef(0);
  const lastTimeRef = useRef(0);
  const velocityXRef = useRef(0);
  const rafIdRef = useRef<number | null>(null);

  const getMetrics = useCallback(() => {
    if (typeof window === "undefined") {
      return { spacingX: 230, apexY: 40, angleStep: 9.4, curveDrop: 14, maxVisibleU: 4.1, itemWidth: 190, itemHeight: 385 };
    }
    const w = window.innerWidth;
    if (w <= 480) {
      return { spacingX: 121, apexY: 24, angleStep: 12, curveDrop: 21, maxVisibleU: 2.4, itemWidth: 116, itemHeight: 270 };
    } else if (w <= 768) {
      return { spacingX: 155, apexY: 28, angleStep: 11.5, curveDrop: 19, maxVisibleU: 3.1, itemWidth: 140, itemHeight: 310 };
    } else if (w <= 1024) {
      return { spacingX: 190, apexY: 32, angleStep: 10.2, curveDrop: 16, maxVisibleU: 3.6, itemWidth: 165, itemHeight: 350 };
    } else {
      return { spacingX: 230, apexY: 40, angleStep: 9.4, curveDrop: 14, maxVisibleU: 4.1, itemWidth: 190, itemHeight: 385 };
    }
  }, []);

  const renderPositions = useCallback(() => {
    const metrics = getMetrics();
    const maxU = metrics.maxVisibleU;
    const current = currentPosRef.current;

    itemsRef.current.forEach((item, idx) => {
      if (!item) return;
      const u = idx - current;
      const absU = Math.abs(u);

      if (absU > maxU + 0.9) {
        item.style.visibility = "hidden";
        item.style.opacity = "0";
        item.style.pointerEvents = "none";
        return;
      }

      item.style.visibility = "visible";
      item.style.pointerEvents = "auto";

      const x = u * metrics.spacingX;
      const y = metrics.apexY + metrics.curveDrop * (u * u);
      const rotation = u * metrics.angleStep;
      const scale = Math.max(0.82, 1 - absU * 0.045);
      const zIndex = Math.round(150 - absU * 15);

      let opacity = 1;
      if (absU > maxU) {
        opacity = Math.max(0, 1 - (absU - maxU) / 0.9);
      }

      item.style.zIndex = zIndex.toString();
      item.style.opacity = opacity.toFixed(3);
      item.style.transform = `translate3d(calc(-50% + ${x.toFixed(1)}px), ${y.toFixed(1)}px, 0) rotate(${rotation.toFixed(2)}deg) scale(${scale.toFixed(3)})`;
    });

    const roundedIdx = Math.max(0, Math.min(products.length - 1, Math.round(current)));
    setActiveIdx((prev) => (prev !== roundedIdx ? roundedIdx : prev));
  }, [getMetrics, products.length]);

  const animate = useCallback(() => {
    const diff = targetPosRef.current - currentPosRef.current;
    if (Math.abs(diff) > 0.001) {
      currentPosRef.current += diff * 0.12;
      renderPositions();
      rafIdRef.current = requestAnimationFrame(animate);
    } else {
      currentPosRef.current = targetPosRef.current;
      renderPositions();
      rafIdRef.current = null;
    }
  }, [renderPositions]);

  const startAnimation = useCallback(() => {
    if (!rafIdRef.current) {
      rafIdRef.current = requestAnimationFrame(animate);
    }
  }, [animate]);

  const goToIndex = useCallback(
    (idx: number) => {
      targetPosRef.current = Math.max(0, Math.min(products.length - 1, idx));
      startAnimation();
    },
    [products.length, startAnimation]
  );

  useEffect(() => {
    const handleResize = () => {
      const metrics = getMetrics();
      itemsRef.current.forEach((it) => {
        if (it) {
          it.style.setProperty("--item-w", `${metrics.itemWidth}px`);
          it.style.setProperty("--item-h", `${metrics.itemHeight}px`);
        }
      });
      renderPositions();
    };

    handleResize();
    window.addEventListener("resize", handleResize, { passive: true });
    return () => {
      window.removeEventListener("resize", handleResize);
      if (rafIdRef.current) cancelAnimationFrame(rafIdRef.current);
    };
  }, [getMetrics, renderPositions]);

  // Pointer drag and touch interactions
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const onPointerDown = (e: PointerEvent) => {
      if (!e.isPrimary || e.button !== 0) return;
      isDraggingRef.current = true;
      hasMovedRef.current = false;
      startXRef.current = e.clientX;
      startYRef.current = e.clientY;
      startPosRef.current = targetPosRef.current;
      lastXRef.current = e.clientX;
      lastTimeRef.current = performance.now();
      velocityXRef.current = 0;

    };

    const onPointerMove = (e: PointerEvent) => {
      if (!isDraggingRef.current) return;
      const dx = e.clientX - startXRef.current;
      const dy = e.clientY - startYRef.current;

      if (!hasMovedRef.current) {
        if (Math.abs(dx) < 6 || Math.abs(dx) <= Math.abs(dy)) return;
        hasMovedRef.current = true;
        viewport.classList.add("is-dragging");
        viewport.setPointerCapture(e.pointerId);
      }

      const now = performance.now();
      const dt = Math.max(1, now - lastTimeRef.current);
      velocityXRef.current = (e.clientX - lastXRef.current) / dt;
      lastXRef.current = e.clientX;
      lastTimeRef.current = now;

      const metrics = getMetrics();
      const deltaIndex = -dx / metrics.spacingX;
      targetPosRef.current = Math.max(-0.4, Math.min(products.length - 0.6, startPosRef.current + deltaIndex));
      startAnimation();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!isDraggingRef.current) return;
      isDraggingRef.current = false;
      viewport.classList.remove("is-dragging");

      if (viewport.hasPointerCapture(e.pointerId)) viewport.releasePointerCapture(e.pointerId);

      if (hasMovedRef.current) {
        let flickOffset = 0;
        if (Math.abs(velocityXRef.current) > 0.35) {
          flickOffset = -velocityXRef.current * 0.45;
        }
        let nextTarget = Math.round(targetPosRef.current + flickOffset);
        targetPosRef.current = Math.max(0, Math.min(products.length - 1, nextTarget));
        startAnimation();
      }
    };

    viewport.addEventListener("pointerdown", onPointerDown);
    viewport.addEventListener("pointermove", onPointerMove);
    viewport.addEventListener("pointerup", onPointerUp);
    viewport.addEventListener("pointercancel", onPointerUp);

    return () => {
      viewport.removeEventListener("pointerdown", onPointerDown);
      viewport.removeEventListener("pointermove", onPointerMove);
      viewport.removeEventListener("pointerup", onPointerUp);
      viewport.removeEventListener("pointercancel", onPointerUp);
    };
  }, [getMetrics, products.length, startAnimation]);

  const currentFlavour = products[activeIdx] || products[0];

  return (
    <>
      {/* Semicircular Curved Showcase Stage */}
      <div
        className="semicircle-stage"
        id="semicircleStage"
        aria-label="IceSpot flavour carousel"
        role="region"
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            const step = event.key === "ArrowLeft" ? -1 : 1;
            goToIndex(Math.round(targetPosRef.current) + step);
          }
        }}
      >
        {/* Navigation Controls: Left & Right Glassmorphic Arrows */}
        <button
          className={`showcase-nav-arrow arrow-prev ${activeIdx <= 0 ? "is-disabled" : ""}`}
          id="showcasePrevBtn"
          aria-label="Previous flavour"
          title="Previous flavour"
          disabled={activeIdx <= 0}
          onClick={() => goToIndex(Math.round(targetPosRef.current) - 1)}
        >
          <svg
            viewBox="0 0 24 24"
            width="22"
            height="22"
            stroke="currentColor"
            strokeWidth="2.5"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="15 18 9 12 15 6"></polyline>
          </svg>
        </button>

        <button
          className={`showcase-nav-arrow arrow-next ${activeIdx >= products.length - 1 ? "is-disabled" : ""}`}
          id="showcaseNextBtn"
          aria-label="Next flavour"
          title="Next flavour"
          disabled={activeIdx >= products.length - 1}
          onClick={() => goToIndex(Math.round(targetPosRef.current) + 1)}
        >
          <svg
            viewBox="0 0 24 24"
            width="22"
            height="22"
            stroke="currentColor"
            strokeWidth="2.5"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="9 18 15 12 9 6"></polyline>
          </svg>
        </button>

        {/* Viewport & Semicircular Track */}
        <div className="semicircle-viewport" id="semicircleViewport" ref={viewportRef}>
          <div className="semicircle-track" id="semicircleTrack">
            {products.map((flavour, idx) => {
              const isCenter = idx === activeIdx;
              return (
                <div
                  key={flavour.id}
                  ref={(el) => {
                    itemsRef.current[idx] = el;
                  }}
                  className={`showcase-item ${isCenter ? "is-center-item" : ""}`}
                  id={`showcase-item-${idx}`}
                  data-index={idx}
                  data-flavor={flavour.name}
                  data-color={flavour.color}
                  data-category={flavour.category}
                  style={{
                    ["--flv-color" as string]: flavour.color,
                    ["--flv-glow" as string]: `${flavour.color}88`,
                  }}
                  role="button"
                  tabIndex={0}
                  aria-label={flavour.name}
                  aria-current={isCenter ? "true" : undefined}
                  onClick={() => {
                    if (!hasMovedRef.current) {
                      if (isCenter) {
                        openOrderModal(flavour.name);
                      } else {
                        goToIndex(idx);
                      }
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      if (isCenter) {
                        openOrderModal(flavour.name);
                      } else {
                        goToIndex(idx);
                      }
                    }
                  }}
                >
                  <div className="showcase-card">
                    <div className="showcase-img-wrap">
                      <Image
                        src={flavour.image}
                        alt={`${flavour.name} packaged ice cream`}
                        className="showcase-product-img"
                        width={298}
                        height={560}
                        draggable={false}
                        priority={isCenter}
                      />
                    </div>
                    <div className="showcase-label-chip">
                      {flavour.name}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Active Flavour Info Hub Below Arc */}
      <div className="showcase-hub-card" id="showcaseHubCard" aria-live="polite">
        <span
          className="hub-category-pill"
          id="hubCategoryPill"
          style={{
            borderColor: `${currentFlavour.color}44`,
            color: currentFlavour.color,
            background: `${currentFlavour.color}14`,
          }}
        >
          {currentFlavour.category}
        </span>
        <h3 className="hub-title" id="hubTitleText">
          {currentFlavour.name}
        </h3>
        <p className="hub-description" id="hubDescText">
          ₹{currentFlavour.price}
        </p>
        <div className="hub-footer">
          <button
            className="btn-card-inquire open-order-modal"
            id="hubInquireBtn"
            onClick={() => openOrderModal(currentFlavour.name)}
          >
            Order / Inquire
          </button>
        </div>
      </div>

      <div className="menu-product-picker">
        <label htmlFor="menu-flavour-picker">Find a flavour</label>
        <select id="menu-flavour-picker" value={activeIdx} onChange={(event) => goToIndex(Number(event.target.value))}>
          {products.map((product, index) => (
            <option key={product.id} value={index}>{product.name}</option>
          ))}
        </select>
        <span>{activeIdx + 1} / {products.length}</span>
      </div>
    </>
  );
}
