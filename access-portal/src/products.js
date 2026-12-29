import fs from 'node:fs';
import { config } from './config.js';

let cached = null;
let cachedMtime = 0;

export function loadProducts() {
  const stat = fs.statSync(config.productsFile);
  if (cached && stat.mtimeMs === cachedMtime) return cached;
  const raw = JSON.parse(fs.readFileSync(config.productsFile, 'utf8'));
  if (!raw || !Array.isArray(raw.products)) {
    throw new Error('Product registry must contain a products array');
  }
  const ids = new Set();
  const products = raw.products.map((product) => {
    if (!product || typeof product.id !== 'string' || !/^[a-z0-9-]+$/.test(product.id)) {
      throw new Error('Every product needs a lowercase id');
    }
    if (ids.has(product.id)) throw new Error(`Duplicate product id: ${product.id}`);
    ids.add(product.id);
    const envDestination = product.destinationEnv ? process.env[product.destinationEnv] : undefined;
    const destination = envDestination !== undefined && envDestination !== ''
      ? envDestination
      : product.destination || null;
    return {
      ...product,
      destination,
      access: product.access || 'internal',
      status: product.status || 'unknown',
      proxy: Boolean(product.proxy),
    };
  });
  cached = products;
  cachedMtime = stat.mtimeMs;
  return products;
}

export function findProduct(id) {
  return loadProducts().find((product) => product.id === id) || null;
}
