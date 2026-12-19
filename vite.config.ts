import { defineConfig } from 'vite';

// GitHub Pages project site: assets served under /BongoBoltu/
export default defineConfig({
  base: './',
  optimizeDeps: { exclude: ['@dimforge/rapier3d-compat'] },
});
