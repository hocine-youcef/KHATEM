import express from 'express';
import multer from 'multer';
import JSZip from 'jszip';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  sanitizeConfig,
  stampPdfDocument,
  stampRasterImage,
  type StampConfig,
} from './server/stampEngine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const app = express();

// Multer in-memory upload (up to 60MB per file)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 60 * 1024 * 1024,
    files: 40,
  },
});

function isPdfFile(file: Express.Multer.File): boolean {
  const mime = (file.mimetype || '').toLowerCase();
  const ext = path.extname(file.originalname || '').toLowerCase();
  return mime === 'application/pdf' || ext === '.pdf';
}

function encodeContentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_');
  const utf8Encoded = encodeURIComponent(filename);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', runtime: 'nodejs' });
});

app.post(
  '/api/stamp/single',
  upload.fields([
    { name: 'target', maxCount: 1 },
    { name: 'stamp', maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const files = req.files as Record<string, Express.Multer.File[]> | undefined;
      const targetFile = files?.target?.[0];
      const stampFile = files?.stamp?.[0];

      if (!targetFile || !stampFile) {
        res.status(400).json({ error: 'Both target document/image and stamp image are required.' });
        return;
      }

      let parsedConfig: Partial<StampConfig> = {};
      if (typeof req.body?.config === 'string') {
        parsedConfig = JSON.parse(req.body.config);
      }
      const config = sanitizeConfig(parsedConfig);

      // Decode UTF-8 original filename if provided separately
      const originalName =
        typeof req.body?.originalName === 'string' && req.body.originalName.trim()
          ? req.body.originalName.trim()
          : targetFile.originalname;

      const output = isPdfFile(targetFile)
        ? await stampPdfDocument(targetFile.buffer, stampFile.buffer, originalName, config)
        : await stampRasterImage(targetFile.buffer, stampFile.buffer, originalName, config);

      res.setHeader('Content-Type', output.mimeType);
      res.setHeader('Content-Disposition', encodeContentDisposition(output.filename));
      res.setHeader('X-Stamped-Filename', encodeURIComponent(output.filename));
      res.send(output.buffer);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to process file.';
      console.error('Error in /api/stamp/single:', err);
      res.status(500).json({ error: message });
    }
  }
);

app.post(
  '/api/stamp/batch',
  upload.fields([
    { name: 'targets', maxCount: 30 },
    { name: 'stamp', maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const files = req.files as Record<string, Express.Multer.File[]> | undefined;
      const targetFiles = files?.targets || [];
      const stampFile = files?.stamp?.[0];

      if (targetFiles.length === 0 || !stampFile) {
        res.status(400).json({ error: 'Target files and stamp image are required.' });
        return;
      }

      let perFileConfigs: Partial<StampConfig>[] = [];
      let originalNames: string[] = [];

      if (typeof req.body?.configs === 'string') {
        const parsed = JSON.parse(req.body.configs);
        perFileConfigs = Array.isArray(parsed) ? parsed : [parsed];
      }
      if (typeof req.body?.originalNames === 'string') {
        const parsedNames = JSON.parse(req.body.originalNames);
        if (Array.isArray(parsedNames)) originalNames = parsedNames;
      }

      const zip = new JSZip();
      const usedNames = new Map<string, number>();

      for (let i = 0; i < targetFiles.length; i++) {
        const target = targetFiles[i];
        const cfg = sanitizeConfig(perFileConfigs[i] || perFileConfigs[0]);
        const origName = originalNames[i] || target.originalname;

        const output = isPdfFile(target)
          ? await stampPdfDocument(target.buffer, stampFile.buffer, origName, cfg)
          : await stampRasterImage(target.buffer, stampFile.buffer, origName, cfg);

        // Ensure unique filename inside ZIP
        let finalName = output.filename;
        const count = usedNames.get(finalName) || 0;
        if (count > 0) {
          const parsedPath = path.parse(finalName);
          finalName = `${parsedPath.name}_${count + 1}${parsedPath.ext}`;
        }
        usedNames.set(output.filename, count + 1);

        zip.file(finalName, output.buffer);
      }

      const zipBuffer = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="stamped_files.zip"');
      res.send(zipBuffer);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Batch stamping failed.';
      console.error('Error in /api/stamp/batch:', err);
      res.status(500).json({ error: message });
    }
  }
);

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Khatm Studio server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
