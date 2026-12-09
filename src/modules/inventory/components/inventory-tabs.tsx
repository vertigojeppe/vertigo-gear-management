import { subHireEnabled, wishListEnabled } from "@/lib/features";
import { InventoryTabLinks } from "./inventory-tab-links";

/** Sub-navigation shared by the inventory list pages; wish list and sub-hire only when switched on (src/lib/features.ts). */
export function InventoryTabs() {
  const tabs = [
    { key: "models", href: "/inventory" },
    { key: "items", href: "/inventory/items" },
    { key: "categories", href: "/inventory/categories" },
    { key: "locations", href: "/inventory/locations" },
    ...(wishListEnabled() ? [{ key: "wishlist", href: "/inventory/wishlist" }] : []),
    ...(subHireEnabled() ? [{ key: "subhire", href: "/inventory/subhire" }] : []),
  ];
  return <InventoryTabLinks tabs={tabs} />;
}
