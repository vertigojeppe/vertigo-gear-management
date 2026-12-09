"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { cn } from "cn";

/** The inventory tabs, with the current page marked (InventoryTabs picks which). */
export function InventoryTabLinks({ tabs }: { tabs: { key: string; href: string }[] }) {
  const pathname = usePathname();
  const t = useTranslations("inventory");
  return (
    <nav className="flex gap-1 overflow-x-auto border-b" aria-label="Inventory sections">
      {tabs.map((tab) => {
        const active = tab.href === "/inventory" ? pathname === "/inventory" || pathname.startsWith("/inventory/models") : pathname.startsWith(tab.href);
        return (
          <Link
            key={tab.key}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm",
              active ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {t(tab.key)}
          </Link>
        );
      })}
    </nav>
  );
}
