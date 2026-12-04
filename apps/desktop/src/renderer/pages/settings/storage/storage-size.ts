export function storageSize(bytes: number) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GiB';
  if (bytes >= 1024 ** 2) return Math.round(bytes / 1024 ** 2) + ' MiB';
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KiB';
  return bytes + ' B';
}
