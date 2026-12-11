// 手动更新 IP 国家库：npm run geo:update（写到 DATA_DIR/geo-ranges.json）
import { updateGeo } from "../server/geo.js";
const d = await updateGeo();
console.log(d ? `已更新：${d.month}，${d.v4.length} 段 IPv4 / ${d.v6.length} 段 IPv6` : "GEO_BAN_COUNTRIES 为空，不需要下载");
