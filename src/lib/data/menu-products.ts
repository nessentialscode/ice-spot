// Product names, categories, prices, and original pack artwork from the IceSpot Kerala menu.
export const MENU_CATEGORIES = ["Milk Candy", "Water Candy"] as const;
export type MenuCategory = (typeof MENU_CATEGORIES)[number];

export interface MenuProduct {
  id: string;
  name: string;
  category: MenuCategory;
  price: number;
  color: string;
  image: string;
}

export const MENU_PRODUCTS: MenuProduct[] = [
  { id: "lotus-biscoff", name: "Lotus Biscoff", category: "Milk Candy", price: 40, color: "#bb6b28", image: "/assets/menu-candy/lotus-biscoff.webp" },
  { id: "blueberry", name: "Blueberry", category: "Milk Candy", price: 40, color: "#6d4096", image: "/assets/menu-candy/blueberry.webp" },
  { id: "alphonso-mango", name: "Alphonso Mango", category: "Milk Candy", price: 40, color: "#c77713", image: "/assets/menu-candy/alphonso-mango.webp" },
  { id: "alphonso-passion", name: "Alphonso Passion", category: "Milk Candy", price: 50, color: "#be691b", image: "/assets/menu-candy/alphonso-passion.webp" },
  { id: "coco-pine-bliss", name: "Coco Pine Bliss", category: "Milk Candy", price: 60, color: "#738631", image: "/assets/menu-candy/coco-pine-bliss.webp" },
  { id: "kulfi", name: "Kulfi", category: "Milk Candy", price: 60, color: "#936418", image: "/assets/menu-candy/kulfi.webp" },
  { id: "pistachio", name: "Pistachio", category: "Milk Candy", price: 45, color: "#507828", image: "/assets/menu-candy/pistachio.webp" },
  { id: "boost-malai", name: "Boost Malai", category: "Milk Candy", price: 40, color: "#9a581c", image: "/assets/menu-candy/boost-malai.webp" },
  { id: "tender-coconut", name: "Tender Coconut", category: "Milk Candy", price: 25, color: "#807337", image: "/assets/menu-candy/tender-coconut.webp" },
  { id: "semiya-paayasam", name: "Semiya Paayasam", category: "Milk Candy", price: 25, color: "#97732b", image: "/assets/menu-candy/semiya-paayasam.webp" },
  { id: "custard-apple", name: "Custard Apple", category: "Milk Candy", price: 25, color: "#667f37", image: "/assets/menu-candy/custard-apple.webp" },
  { id: "chocolate", name: "Chocolate", category: "Milk Candy", price: 25, color: "#673a32", image: "/assets/menu-candy/chocolate.webp" },
  { id: "passion-fruit", name: "Passion Fruit", category: "Milk Candy", price: 35, color: "#ad7113", image: "/assets/menu-candy/passion-fruit.webp" },
  { id: "gulab", name: "Gulab", category: "Milk Candy", price: 30, color: "#9c4632", image: "/assets/menu-candy/gulab.webp" },
  { id: "palada", name: "Palada", category: "Milk Candy", price: 30, color: "#91712a", image: "/assets/menu-candy/palada.webp" },
  { id: "cold-coffee", name: "Cold Coffee", category: "Milk Candy", price: 30, color: "#875322", image: "/assets/menu-candy/cold-coffee.webp" },
  { id: "red-velvet", name: "Red Velvet", category: "Milk Candy", price: 50, color: "#a52e50", image: "/assets/menu-candy/red-velvet.webp" },
  { id: "snickers", name: "Snickers", category: "Milk Candy", price: 35, color: "#873f2c", image: "/assets/menu-candy/snickers.webp" },
  { id: "rasamalai", name: "Rasamalai", category: "Milk Candy", price: 35, color: "#a57825", image: "/assets/menu-candy/rasamalai.webp" },
  { id: "kitkat", name: "KitKat", category: "Milk Candy", price: 35, color: "#713429", image: "/assets/menu-candy/kitkat.webp" },
  { id: "avocado", name: "Avocado", category: "Milk Candy", price: 20, color: "#47733a", image: "/assets/menu-candy/avocado.webp" },
  { id: "chikku", name: "Chikku", category: "Milk Candy", price: 20, color: "#a96731", image: "/assets/menu-candy/chikku.webp" },
  { id: "oreo", name: "Oreo", category: "Milk Candy", price: 20, color: "#4d384f", image: "/assets/menu-candy/oreo.webp" },
  { id: "white-guava", name: "White Guava", category: "Milk Candy", price: 20, color: "#688b36", image: "/assets/menu-candy/white-guava.webp" },
  { id: "jack-fruit", name: "Jack Fruit", category: "Milk Candy", price: 20, color: "#9a7617", image: "/assets/menu-candy/jack-fruit.webp" },
  { id: "strawberry", name: "Strawberry", category: "Milk Candy", price: 20, color: "#b5335b", image: "/assets/menu-candy/strawberry.webp" },
  { id: "pina-chikka", name: "Pina Chikka", category: "Milk Candy", price: 20, color: "#a57922", image: "/assets/menu-candy/pina-chikka.webp" },
  { id: "naruneendi", name: "Naruneendi", category: "Milk Candy", price: 20, color: "#b55429", image: "/assets/menu-candy/naruneendi.webp" },
  { id: "malai-kulfi", name: "Malai Kulfi", category: "Milk Candy", price: 25, color: "#8d7326", image: "/assets/menu-candy/malai-kulfi.webp" },
  { id: "fig", name: "Fig", category: "Milk Candy", price: 25, color: "#a64044", image: "/assets/menu-candy/fig.webp" },
  { id: "cherry", name: "Cherry", category: "Milk Candy", price: 20, color: "#a92c50", image: "/assets/menu-candy/cherry.webp" },
  { id: "english-delight", name: "English Delight", category: "Milk Candy", price: 25, color: "#8e684e", image: "/assets/menu-candy/english-delight.webp" },
  { id: "mango", name: "Mango", category: "Water Candy", price: 10, color: "#bb681f", image: "/assets/menu-candy/mango.webp" },
  { id: "watermelon", name: "Watermelon", category: "Water Candy", price: 10, color: "#b63854", image: "/assets/menu-candy/watermelon.webp" },
  { id: "mosambi", name: "Mosambi", category: "Water Candy", price: 10, color: "#947821", image: "/assets/menu-candy/mosambi.webp" },
  { id: "orange", name: "Orange", category: "Water Candy", price: 10, color: "#af5b1e", image: "/assets/menu-candy/orange.webp" },
  { id: "pineapple", name: "Pineapple", category: "Water Candy", price: 10, color: "#a17a1a", image: "/assets/menu-candy/pineapple.webp" },
  { id: "mojito", name: "Mojito", category: "Water Candy", price: 15, color: "#5d813d", image: "/assets/menu-candy/mojito.webp" },
  { id: "pink-guava", name: "Pink Guava", category: "Water Candy", price: 15, color: "#ad4169", image: "/assets/menu-candy/pink-guava.webp" },
  { id: "green-apple", name: "Green Apple", category: "Water Candy", price: 15, color: "#5f8635", image: "/assets/menu-candy/green-apple.webp" },
  { id: "mixed-fruit", name: "Mixed Fruit", category: "Water Candy", price: 20, color: "#a12759", image: "/assets/menu-candy/mixed-fruit.webp" },
  { id: "kiwi", name: "Kiwi", category: "Water Candy", price: 30, color: "#608139", image: "/assets/menu-candy/kiwi.webp" },
  { id: "ginger-lime", name: "Ginger Lime", category: "Water Candy", price: 30, color: "#597c39", image: "/assets/menu-candy/ginger-lime.webp" },
];

const wheelProductIds = [
  "strawberry", "avocado", "alphonso-mango", "tender-coconut", "chocolate",
  "watermelon", "kiwi", "lotus-biscoff", "blueberry", "pink-guava",
];

export const FEATURED_MENU_PRODUCTS = wheelProductIds.map((id) => {
  const product = MENU_PRODUCTS.find((item) => item.id === id);
  if (!product) throw new Error(`Unknown featured menu product: ${id}`);
  return product;
});
