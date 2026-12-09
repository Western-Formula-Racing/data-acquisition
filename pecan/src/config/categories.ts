/**
 * Category Configuration
 * 
 * Centralized configuration for CAN message categories.
 * Parses a simple text file format for easy configuration.
 * 
 * Format:
 * CategoryName,Color,MessageIDs
 *
 * Examples:
 * BMS,bg-orange-600,0x202,0x425-0x427
 * VCU,bg-sky-600,2000,2002
 *
 * Edits in Settings are kept in this browser (and in the account when signed in).
 */

import { useSyncExternalStore } from 'react';
import categoryConfig from '../assets/categories.txt?raw';

export interface Category {
  name: string;
  color: string;
  /** Inclusive [first, last] CAN ID ranges; a single ID is [id, id]. */
  ranges: Array<[number, number]>;
}

/**
 * Default category for uncategorized messages
 */
export const DEFAULT_CATEGORY = {
  name: "NO CAT",
  color: "bg-zinc-600"
};

/** PECAN's own link rows, like __car_link__, which have no CAN ID. */
export const LINK_CATEGORY = {
  name: "LINK",
  color: "bg-slate-600"
};

const STORAGE_KEY = "pecan:categories";
const CAN_STD_MAX = 0x7ff;
const CAN_EFF_FLAG = 0x80000000;

/** "0x0A0" or "160". A DBC marks extended IDs with bit 31, which the Dashboard's IDs don't have. */
function parseId(text: string): number {
  const id = /^0x[0-9a-f]+$/i.test(text) ? parseInt(text, 16) : /^\d+$/.test(text) ? parseInt(text, 10) : NaN;
  return id > CAN_STD_MAX ? (id & ~CAN_EFF_FLAG) >>> 0 : id;
}

/**
 * Parse the category configuration file
 */
function parseCategories(configText: string): Category[] {
  const categories: Category[] = [];

  for (const line of configText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue;
    }

    const parts = trimmed.split(',').map(p => p.trim());
    if (parts.length < 3) {
      console.warn(`Invalid category line: ${line}`);
      continue;
    }

    const [name, color, ...idParts] = parts;
    const ranges: Array<[number, number]> = [];
    for (const part of idParts) {
      const [first, last = first] = part.split('-').map(parseId);
      if (!isNaN(first) && !isNaN(last)) ranges.push([Math.min(first, last), Math.max(first, last)]);
    }
    categories.push({ name, color, ranges });
  }

  return categories;
}

function savedConfig(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** The categories PECAN ships with, from src/assets/categories.txt. */
export const DEFAULT_CATEGORY_CONFIG = categoryConfig;

let currentCategoryConfigText = savedConfig() ?? categoryConfig;
let CATEGORIES: Category[] = parseCategories(currentCategoryConfigText);
let version = 0;
const listeners = new Set<() => void>();

/**
 * Returns the raw text representation currently driving the categories
 */
export function getCategoryConfigString(): string {
  return currentCategoryConfigText;
}

/**
 * Overrides the internal category configurations with a new text string
 * @param configText - The raw category configuration text
 */
export function updateCategories(configText: string) {
  currentCategoryConfigText = configText;
  CATEGORIES = parseCategories(configText);
  version++;
  listeners.forEach((listener) => listener());
}

/** Applies categories and keeps them in this browser, or forgets them when they're the defaults. */
export function saveCategories(configText: string) {
  updateCategories(configText);
  try {
    if (configText === categoryConfig) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, configText);
  } catch {
    // Private browsing can refuse storage; the change still applies until reload.
  }
}

/** Re-renders a component when the categories change, so rows pick up an edit at once. */
export function useCategoriesVersion(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version
  );
}

/**
 * Determine the category for a CAN message
 * @param msgID - CAN message ID (as string)
 * @param explicitCategory - Optional explicit category override
 * @returns Category name
 */
export function determineCategory(
  msgID: string,
  explicitCategory?: string
): string {
  if (explicitCategory) return explicitCategory;
  if (/^__(car_link|link_|system_stats)/.test(msgID)) return LINK_CATEGORY.name;

  const numericId = parseId(msgID);
  if (isNaN(numericId)) return DEFAULT_CATEGORY.name;

  const category = CATEGORIES.find((cat) =>
    cat.ranges.some(([first, last]) => numericId >= first && numericId <= last)
  );
  return category?.name ?? DEFAULT_CATEGORY.name;
}

/**
 * Get the color class for a category
 * @param categoryName - Category name
 * @returns Tailwind CSS color class
 */
export function getCategoryColor(categoryName: string): string {
  if (categoryName === LINK_CATEGORY.name) return LINK_CATEGORY.color;
  const category = CATEGORIES.find(cat => cat.name === categoryName);
  return category?.color ?? DEFAULT_CATEGORY.color;
}

/** Where a category sorts: in config order, then LINK, then NO CAT. */
export function getCategoryRank(categoryName: string): number {
  const index = CATEGORIES.findIndex(cat => cat.name === categoryName);
  if (index >= 0) return index;
  return categoryName === LINK_CATEGORY.name ? CATEGORIES.length : CATEGORIES.length + 1;
}

/**
 * Get all category names
 * @returns Array of category names
 */
export function getAllCategoryNames(): string[] {
  return CATEGORIES.map(cat => cat.name);
}
