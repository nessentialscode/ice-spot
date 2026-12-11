"use client";

import Image from "next/image";
import type { MenuProduct } from "@/lib/data/menu-products";
import { useOrderModal } from "@/context/OrderModalContext";

export default function FlavourCard({ flavour }: { flavour: MenuProduct }) {
  const { openOrderModal } = useOrderModal();

  return (
    <article className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-[#ead7e8] bg-white">
      <div
        className="flex aspect-[4/5] items-center justify-center overflow-hidden p-4"
        style={{ background: `radial-gradient(ellipse at center, ${flavour.color}38, #fffaf5 75%)` }}
      >
        <Image
          src={flavour.image}
          alt={`${flavour.name} IceSpot wrapper`}
          width={298}
          height={560}
          className="h-full w-auto object-contain drop-shadow-md"
        />
      </div>
      <div className="flex flex-1 flex-col gap-2 p-3 sm:p-5">
        <p className="text-xs font-semibold text-[#693875]">{flavour.category}</p>
        <h2 className="text-base font-extrabold leading-tight text-[#452057] sm:text-xl">{flavour.name}</h2>
        <p className="mb-2 font-bold text-[#8d2c60]">₹{flavour.price}</p>
        <button
          type="button"
          onClick={() => openOrderModal(flavour.name)}
          className="mt-auto rounded-xl bg-[#612971] px-2 py-2.5 text-sm font-bold text-white hover:bg-[#793684] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#612971]"
        >
          Order / Inquire
        </button>
      </div>
    </article>
  );
}
