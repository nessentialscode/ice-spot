"use client";

import React, { useState, useRef, useEffect } from "react";
import Image from "next/image";
import { FEATURED_MENU_PRODUCTS, type MenuProduct } from "@/lib/data/menu-products";

const WHEEL_RADIUS_PERCENT = 36.5;

export default function SticksWheel() {
  const [activeFlavour, setActiveFlavour] = useState<MenuProduct | null>(null);
  const resetTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const handleActivate = (flavour: MenuProduct) => {
    if (resetTimeoutRef.current) {
      clearTimeout(resetTimeoutRef.current);
      resetTimeoutRef.current = null;
    }
    setActiveFlavour(flavour);
  };

  const handleDeactivate = () => {
    if (resetTimeoutRef.current) {
      clearTimeout(resetTimeoutRef.current);
    }
    resetTimeoutRef.current = setTimeout(() => {
      setActiveFlavour(null);
    }, 180);
  };

  useEffect(() => {
    const handleDocumentClick = (e: MouseEvent) => {
      if (stageRef.current && !stageRef.current.contains(e.target as Node)) {
        setActiveFlavour(null);
      }
    };
    document.addEventListener("click", handleDocumentClick);
    return () => {
      document.removeEventListener("click", handleDocumentClick);
      if (resetTimeoutRef.current) clearTimeout(resetTimeoutRef.current);
    };
  }, []);

  return (
    <div
      ref={stageRef}
      className={`sticks-wheel-stage ${activeFlavour ? "has-active" : ""}`}
      id="sticksWheelStage"
      aria-label="Featured IceSpot flavours arranged in a circle"
    >
      {/* Subtle Icespot Wordmark & Aura Behind Sticks */}
      <div className="wheel-backdrop-aura" aria-hidden="true">
        <div className="wheel-aura-glow"></div>
        <div className="wheel-center-wordmark">
          <span className="wm-text">icespot</span>
          <span className="wm-sub">Live in Freshness</span>
        </div>
      </div>

      {/* Interactive Central Flavor Indicator (Updates on hover / tap) */}
      <div
        className={`wheel-center-hub ${activeFlavour ? "is-active" : ""}`}
        id="wheelCenterHub"
        aria-live="polite"
      >
        <span
          className="hub-badge"
          id="hubBadge"
          style={
            activeFlavour
              ? {
                  borderColor: activeFlavour.color,
                  boxShadow: `0 0 16px ${activeFlavour.color}99`,
                }
              : undefined
          }
        >
          {activeFlavour ? activeFlavour.name : "Explore the menu"}
        </span>
        <p className="hub-desc" id="hubDesc">
          {activeFlavour ? `${activeFlavour.category} · ₹${activeFlavour.price}` : "Hover or tap a flavour"}
        </p>
      </div>

      {/* The 10 Interactive Ice Cream Sticks */}
      <div className="sticks-ring" id="sticksRing">
        {FEATURED_MENU_PRODUCTS.map((item, idx) => {
          const angle = idx * (360 / FEATURED_MENU_PRODUCTS.length);
          const radians = (angle * Math.PI) / 180;
          const left = Math.round((50 + Math.sin(radians) * WHEEL_RADIUS_PERCENT) * 1000) / 1000;
          const top = Math.round((50 - Math.cos(radians) * WHEEL_RADIUS_PERCENT) * 1000) / 1000;
          const isSelected = activeFlavour?.id === item.id;
          return (
            <div
              key={item.id}
              className={`stick-item ${isSelected ? "is-selected" : ""}`}
              id={`stick-${item.id}`}
              style={{
                left: `${left}%`,
                top: `${top}%`,
                rotate: `${angle}deg`,
                ["--pack-angle" as string]: `${-angle}deg`,
                ["--stick-color" as string]: item.color,
                ["--stick-glow" as string]: `${item.color}aa`,
              }}
              role="button"
              tabIndex={0}
              aria-label={`${item.name}, ${item.category}`}
              onMouseEnter={() => handleActivate(item)}
              onMouseLeave={handleDeactivate}
              onFocus={() => handleActivate(item)}
              onBlur={handleDeactivate}
              onClick={(e) => {
                e.stopPropagation();
                handleActivate(item);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handleActivate(item);
                } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                  e.preventDefault();
                  const nextFlavour = FEATURED_MENU_PRODUCTS[(idx + 1) % FEATURED_MENU_PRODUCTS.length];
                  handleActivate(nextFlavour);
                  document.getElementById(`stick-${nextFlavour.id}`)?.focus();
                } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const prevFlavour = FEATURED_MENU_PRODUCTS[(idx - 1 + FEATURED_MENU_PRODUCTS.length) % FEATURED_MENU_PRODUCTS.length];
                  handleActivate(prevFlavour);
                  document.getElementById(`stick-${prevFlavour.id}`)?.focus();
                }
              }}
            >
              <div className="stick-hit-area">
                <Image
                  src={item.image}
                  alt=""
                  className="stick-product-img"
                  width={298}
                  height={560}
                  priority
                  draggable={false}
                />
              </div>
              <div className="stick-floating-tooltip" aria-hidden="true">
                {item.name}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
