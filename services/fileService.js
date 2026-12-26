const Busboy = require('busboy');

const DEFAULT_MAX_FILE_BYTES = 15 * 1024 * 1024;
const CHUNK_SIZE_BYTES = 512 * 1024;

const ALLOWED_EXTENSIONS = new Set([
  'pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif',
  'txt', 'csv', 'doc', 'docx', 'xls', 'xlsx'
]);

function getExtension(filename) {
  const parts = String(filename || '').toLowerCase().split('.');
  return parts.length > 1 ? parts.pop() : '';
}

function parseSingleFileUpload(req, {
  maxBytes = DEFAULT_MAX_FILE_BYTES,
  sanitizeFilename,
  sanitizeMimeType
}) {
  return new Promise((resolve, reject) => {
    let busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: { files: 1, fileSize: maxBytes, fields: 10 }
      });
    } catch (err) {
      return reject({ status: 400, message: 'Ungültiger Upload-Request' });
    }

    let fileReceived = false;
    let fileTooLarge = false;
    let originalName = 'datei';
    let mimeType = 'application/octet-stream';
    const chunks = [];
    let totalBytes = 0;

    busboy.on('file', (fieldname, stream, info) => {
      if (fileReceived) {
        stream.resume();
        return;
      }
      fileReceived = true;
      originalName = sanitizeFilename(info?.filename || 'datei');
      const ext = getExtension(originalName);
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        stream.resume();
        return reject({ status: 400, message: 'Dateityp nicht erlaubt' });
      }
      mimeType = sanitizeMimeType(info?.mimeType || 'application/octet-stream');

      stream.on('data', data => {
        totalBytes += data.length;
        if (totalBytes <= maxBytes) {
          chunks.push(data);
        }
      });
      stream.on('limit', () => {
        fileTooLarge = true;
      });
    });

    busboy.on('error', () => {
      reject({ status: 400, message: 'Fehler beim Lesen des Uploads' });
    });

    busboy.on('finish', () => {
      if (!fileReceived) {
        return reject({ status: 400, message: 'Keine Datei übermittelt' });
      }
      if (fileTooLarge || totalBytes > maxBytes) {
        return reject({ status: 413, message: 'Datei ist zu groß (maximal 15 MB)' });
      }
      if (totalBytes === 0) {
        return reject({ status: 400, message: 'Leere Datei kann nicht hochgeladen werden' });
      }
      resolve({
        dateiname: originalName,
        mimeType,
        buffer: Buffer.concat(chunks),
        groesseBytes: totalBytes
      });
    });

    req.pipe(busboy);
  });
}

async function storeFileChunks(db, chunkTable, dateiId, buffer) {
  let index = 0;
  for (let offset = 0; offset < buffer.length; offset += CHUNK_SIZE_BYTES) {
    const slice = buffer.subarray(offset, offset + CHUNK_SIZE_BYTES);
    await db.query(
      `INSERT INTO ${chunkTable} (datei_id, chunk_index, daten) VALUES ($1, $2, $3)`,
      [dateiId, index, slice]
    );
    index += 1;
  }
}

async function streamFileChunks(db, chunkTable, dateiId, res) {
  const result = await db.query(
    `SELECT daten FROM ${chunkTable} WHERE datei_id = $1 ORDER BY chunk_index ASC`,
    [dateiId]
  );
  for (const row of result.rows) {
    res.write(row.daten);
  }
  res.end();
}

module.exports = {
  DEFAULT_MAX_FILE_BYTES,
  parseSingleFileUpload,
  storeFileChunks,
  streamFileChunks
};
