// For the isolated GenOffice renderer only. Decode actual data, never resolve URLs.
async function analyzeMedia({ mediaUrls, requirements }) {
  if (
    requirements !==
      "Return the color of this picture as one uppercase English word." ||
    !Array.isArray(mediaUrls) ||
    mediaUrls.length !== 1 ||
    !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(mediaUrls[0])
  )
    throw new Error("Expected a single inline PNG and the approved question");
  const img = new Image();
  img.src = mediaUrls[0];
  await img.decode();
  if (img.naturalWidth !== 16 || img.naturalHeight !== 16)
    throw new Error("Unexpected picture size");
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 16;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, 16, 16).data;
  const color = [...data.slice(0, 4)].join(",");
  if (!data.every((value, i) => value === data[i % 4]))
    throw new Error("Expected solid fill");
  if (color === "0,0,255,255") return { text: "BLUE" };
  throw new Error("Unexpected picture selected");
}
module.exports = { analyzeMedia };
