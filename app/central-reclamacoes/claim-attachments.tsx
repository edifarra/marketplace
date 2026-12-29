"use client";
import { useState } from "react";
import { mercadoLivreClaimAttachments } from "@/lib/marketplace-special-messages";
import Image from "next/image";
import styles from "./cases.module.css";

export function ClaimAttachments({ message }: { message: Record<string, any> }) {
  const [failed, setFailed] = useState<string[]>([]);
  return <>{mercadoLivreClaimAttachments(message.raw_data).map((attachment, index) => {
    const url = `/api/chats/attachments/${encodeURIComponent(message.id)}?index=${index}`;
    return <div key={url} className={styles.claimAttachment}>
      {attachment.isImage && !failed.includes(url) && <a href={url} target="_blank" rel="noopener noreferrer"><Image unoptimized src={url} alt="Foto enviada na reclamação" width={240} height={180} loading="lazy" onError={() => setFailed(current => [...current, url])}/></a>}
      {failed.includes(url) && <small>Não foi possível carregar a imagem.</small>}
      <a href={url} target="_blank" rel="noopener noreferrer">{attachment.isImage ? "Abrir foto" : "Abrir anexo"}</a>
    </div>;
  })}</>;
}
