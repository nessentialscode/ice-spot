"use client";

import { useState } from "react";
import { MENU_CATEGORIES, MENU_PRODUCTS, type MenuCategory } from "@/lib/data/menu-products";
import FlavourCard from "@/components/products/FlavourCard";

export default function FlavoursPage() {
  const [category, setCategory] = useState<MenuCategory | "All">("All");
  const products = category === "All"
    ? MENU_PRODUCTS
    : MENU_PRODUCTS.filter((product) => product.category === category);

  return (
    <div className="public-page">
      <section className="public-page-hero px-6 pb-12 pt-28 text-center text-white md:pt-36">
        <h1 className="font-serif text-4xl font-bold text-[#fff2ba] md:text-6xl">Our Flavours</h1>
        <p className="mt-3 text-sm text-[#f9e9ff] sm:text-base">Explore the IceSpot Milk Candy and Water Candy menu.</p>
      </section>

      <section className="mx-auto max-w-7xl px-4 pb-14 pt-6 sm:px-6 lg:px-8">
        <div className="menu-category-switch mb-8" role="group" aria-label="Candy category">
          {(["All", ...MENU_CATEGORIES] as const).map((option) => (
            <button key={option} type="button" aria-pressed={category === option} onClick={() => setCategory(option)}>
              {option === "All" ? "All Flavours" : option}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-3 sm:gap-6 lg:grid-cols-4">
          {products.map((product) => <FlavourCard key={product.id} flavour={product} />)}
        </div>
      </section>
    </div>
  );
}
