import React from "react";
import Image from "next/image";
import SticksWheel from "./SticksWheel";

export default function Hero() {
  return (
    <section className="hero-section menu-hero" id="heroSection">
      {/* Giant Low-Opacity Background Wordmark for Depth */}
      <div className="hero-watermark" aria-hidden="true">
        Icespot
      </div>

      {/* Floating Decorative Objects with Depth of Field (Desktop) */}
      <div className="floating-decor decor-strawberry-top" aria-hidden="true">
        <Image
          src="/assets/floating-strawberry.png"
          alt=""
          width={110}
          height={110}
          priority
        />
      </div>

      <div className="floating-decor decor-almonds-right" aria-hidden="true">
        <Image
          src="/assets/floating-almonds.png"
          alt=""
          width={150}
          height={150}
          priority
        />
      </div>

      {/* Ten Ice Cream Sticks Circular Attraction */}
      <SticksWheel />

      <div className="catalogue-orchard">
        <Image
          className="orchard-illustration"
          src="/assets/menu-candy/orchard-coconut-harvest.webp"
          alt=""
          width={368}
          height={456}
        />
        <h1 className="orchard-caption">
          <span>Handpicked pure, farm-fresh fruits</span>{" "}
          <span>with care to every bite</span>
        </h1>
        <Image
          className="orchard-illustration"
          src="/assets/menu-candy/orchard-fruit-harvest.webp"
          alt=""
          width={261}
          height={495}
        />
      </div>
    </section>
  );
}
