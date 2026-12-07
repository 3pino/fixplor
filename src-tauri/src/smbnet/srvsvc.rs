//! NDR32 による `srvsvc` (`NetrShareEnum` レベル 1) のフォールバック実装。
//!
//! `smb` / `smb-rpc` クレートは NDR64 のみを提案するため、NDR32 のみを受け付ける
//! サーバー（Samba や NAS など）では `BindAck` が `ProposedTransferSyntaxesNotSupported` で失敗する。
//! その場合に NDR32 で `\PIPE\srvsvc` に接続し、共有の一覧を取得する。

use crate::fs::{FsError, FsResult};
use smb_rpc::interface::{RpcInterface, ShareKind, SrvSvc};
use smb_rpc::pdu::{
    DcRpcCoPktBind, DcRpcCoPktBindContextElement, DcRpcCoPktRequest,
    DcRpcCoPktResponseContent, DceRpcCoPktBindAckDefResult, DceRpcCoPktFlags,
    DceRpcCoRequestPkt, DceRpcCoResponsePkt, DceRpcSyntaxId,
};
use smbrs::{Client, PipeRpcConnection};

const PACKED_DREP: u32 = 0x10;
const OPNUM_NETR_SHARE_ENUM: u16 = 0x0f;
const DEFAULT_FRAG_LIMIT: u16 = 4280;
const MAX_BIND_READ: u32 = 4096;
const NDR32_UUID: &str = "8a885d04-1ceb-11c9-9fe8-08002b104860";

/// `NetrShareEnum` が返した 1 つの共有
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareItem {
    pub name: String,
    pub is_disk: bool,
}

fn ndr32_syntax() -> DceRpcSyntaxId {
    DceRpcSyntaxId {
        uuid: NDR32_UUID.parse().expect("valid NDR32 UUID"),
        version: 2,
    }
}

fn rpc_flags(first: bool, last: bool) -> DceRpcCoPktFlags {
    DceRpcCoPktFlags::new().with_first_frag(first).with_last_frag(last)
}

fn align4(buf: &mut Vec<u8>) {
    while !buf.len().is_multiple_of(4) {
        buf.push(0);
    }
}

fn push_ndr32_utf16z(buf: &mut Vec<u8>, s: &str) {
    let mut units: Vec<u16> = s.encode_utf16().collect();
    units.push(0);
    let len = units.len() as u32;
    buf.extend_from_slice(&len.to_le_bytes()); // MaxCount
    buf.extend_from_slice(&0u32.to_le_bytes()); // Offset
    buf.extend_from_slice(&len.to_le_bytes()); // ActualCount
    for u in units {
        buf.extend_from_slice(&u.to_le_bytes());
    }
    align4(buf);
}

/// `NetrShareEnum` (レベル 1) の NDR32 スタブを組み立てる
pub fn encode_netr_share_enum_in(server: &str) -> Vec<u8> {
    let mut buf = Vec::with_capacity(96);
    // ServerName: [in, string, unique] wchar_t*
    buf.extend_from_slice(&0x0002_0000u32.to_le_bytes());
    push_ndr32_utf16z(&mut buf, server);
    // InfoStruct: SHARE_ENUM_STRUCT (Level = 1, Union switch = 1)
    buf.extend_from_slice(&1u32.to_le_bytes());
    buf.extend_from_slice(&1u32.to_le_bytes());
    buf.extend_from_slice(&0x0002_0004u32.to_le_bytes()); // Info1 ptr
    buf.extend_from_slice(&0u32.to_le_bytes()); // EntriesRead = 0
    buf.extend_from_slice(&0u32.to_le_bytes()); // Buffer = NULL
    // PreferedMaximumLength = MAX_PREFERRED_LENGTH
    buf.extend_from_slice(&u32::MAX.to_le_bytes());
    // ResumeHandle = NULL
    buf.extend_from_slice(&0u32.to_le_bytes());
    buf
}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read_u32(&mut self) -> FsResult<u32> {
        let end = self.pos.checked_add(4).ok_or_else(|| FsError::new("io", "SMB: 共有一覧の応答が途中で切れました"))?;
        let slice = self.data.get(self.pos..end).ok_or_else(|| FsError::new("io", "SMB: 共有一覧の応答が途中で切れました"))?;
        self.pos = end;
        Ok(u32::from_le_bytes(slice.try_into().unwrap()))
    }

    fn read_u16(&mut self) -> FsResult<u16> {
        let end = self.pos.checked_add(2).ok_or_else(|| FsError::new("io", "SMB: 共有一覧の応答が途中で切れました"))?;
        let slice = self.data.get(self.pos..end).ok_or_else(|| FsError::new("io", "SMB: 共有一覧の応答が途中で切れました"))?;
        self.pos = end;
        Ok(u16::from_le_bytes(slice.try_into().unwrap()))
    }

    fn align4(&mut self) {
        let rem = self.pos % 4;
        if rem != 0 {
            self.pos = (self.pos + (4 - rem)).min(self.data.len());
        }
    }

    fn read_ndr32_utf16z(&mut self) -> FsResult<String> {
        let _max_count = self.read_u32()?;
        let _offset = self.read_u32()?;
        let actual_count = self.read_u32()? as usize;
        if actual_count > 65536 {
            return Err(FsError::new("io", "SMB: 共有名が長すぎます"));
        }
        let mut units = Vec::with_capacity(actual_count);
        for _ in 0..actual_count {
            units.push(self.read_u16()?);
        }
        self.align4();
        while units.last() == Some(&0) {
            units.pop();
        }
        Ok(String::from_utf16_lossy(&units))
    }
}

/// `NetrShareEnum` (レベル 1) の NDR32 応答スタブを解析する
pub fn decode_netr_share_enum_out(stub: &[u8]) -> FsResult<Vec<ShareItem>> {
    let mut c = Cursor::new(stub);
    let level = c.read_u32()?;
    let switch_is = c.read_u32()?;
    if level != 1 || switch_is != 1 {
        return Err(FsError::new("io", format!("SMB: 共有一覧の応答形式が想定外です (level={level}, switch={switch_is})")));
    }
    let info1_ptr = c.read_u32()?;
    if info1_ptr == 0 {
        return Ok(Vec::new());
    }
    let entries_read = c.read_u32()? as usize;
    let buf_ptr = c.read_u32()?;
    let mut items = Vec::new();
    if buf_ptr != 0 {
        let max_count = c.read_u32()? as usize;
        if max_count < entries_read || entries_read > 65536 {
            return Err(FsError::new("io", "SMB: 共有一覧の件数が不正です"));
        }
        let mut headers = Vec::with_capacity(entries_read);
        for _ in 0..entries_read {
            let name_ptr = c.read_u32()?;
            let share_type = c.read_u32()?;
            let remark_ptr = c.read_u32()?;
            headers.push((name_ptr, share_type, remark_ptr));
        }
        for (name_ptr, share_type, remark_ptr) in headers {
            let name = if name_ptr != 0 { c.read_ndr32_utf16z()? } else { String::new() };
            if remark_ptr != 0 {
                let _ = c.read_ndr32_utf16z()?;
            }
            // ShareType の下位 2 ビットが ShareKind (0 = Disk)
            let is_disk = (share_type & 0x03) == (ShareKind::Disk as u32);
            items.push(ShareItem { name, is_disk });
        }
    }
    let _total_entries = c.read_u32()?;
    let resume_ptr = c.read_u32()?;
    if resume_ptr != 0 {
        let _resume = c.read_u32()?;
    }
    if c.pos + 4 <= stub.len() {
        let status = c.read_u32()?;
        // 0 = NERR_Success, 234 = ERROR_MORE_DATA
        if status != 0 && status != 234 {
            return Err(FsError::new(
                if status == 5 { "auth" } else { "io" },
                format!("SMB: 共有の一覧を取得できませんでした (status={status})"),
            ));
        }
    }
    Ok(items)
}

/// NDR32 で `\PIPE\srvsvc` へ接続し、共有の一覧を取得する
pub async fn list_shares_ndr32(client: &Client, server: &str) -> FsResult<Vec<ShareItem>> {
    let mut pipe = client.open_pipe(server, "srvsvc").await.map_err(|e| super::ops::stage("ndr32_open_pipe", super::ops::err(e)))?;
    let ndr32 = ndr32_syntax();
    let bind_req = DceRpcCoRequestPkt::new(
        DcRpcCoPktBind {
            max_xmit_frag: DEFAULT_FRAG_LIMIT,
            max_recv_frag: DEFAULT_FRAG_LIMIT,
            assoc_group_id: 0,
            context_elements: vec![DcRpcCoPktBindContextElement {
                context_id: 0,
                abstract_syntax: <SrvSvc<PipeRpcConnection> as RpcInterface<PipeRpcConnection>>::SYNTAX_ID,
                transfer_syntaxes: vec![ndr32.clone()],
            }],
        }
        .into(),
        2,
        rpc_flags(true, true),
        PACKED_DREP,
    );
    let bind_bytes: Vec<u8> = bind_req.try_into().map_err(|e| FsError::new("io", format!("SMB: {e}")))?;
    let bind_raw = pipe.write_and_read(bind_bytes, MAX_BIND_READ).await.map_err(|e| super::ops::stage("ndr32_bind", super::ops::err(e)))?;
    let bind_pkt = DceRpcCoResponsePkt::try_from(bind_raw.as_slice()).map_err(|e| FsError::new("io", format!("SMB: {e}")))?;
    let max_xmit = match bind_pkt.content() {
        DcRpcCoPktResponseContent::BindAck(ack) => {
            let Some(res) = ack.results.first() else {
                return Err(FsError::new("io", "SMB: BindAck の結果が空です"));
            };
            if res.result != DceRpcCoPktBindAckDefResult::Acceptance || res.syntax != ndr32 {
                return Err(FsError::new("io", format!("SMB: NDR32 バインドが拒否されました: {res:?}")));
            }
            u32::from(ack.max_xmit_frag).max(1024)
        }
        other => return Err(FsError::new("io", format!("SMB: BindAck を期待しましたが {other:?} を受信しました"))),
    };

    let req = DceRpcCoRequestPkt::new(
        DcRpcCoPktRequest {
            alloc_hint: DcRpcCoPktRequest::ALLOC_HINT_NONE,
            context_id: 0,
            opnum: OPNUM_NETR_SHARE_ENUM,
            stub_data: encode_netr_share_enum_in(server),
        }
        .into(),
        3,
        rpc_flags(true, true),
        PACKED_DREP,
    );
    let req_bytes: Vec<u8> = req.try_into().map_err(|e| FsError::new("io", format!("SMB: {e}")))?;
    let mut raw = pipe.transceive(req_bytes, max_xmit).await.map_err(|e| super::ops::stage("ndr32_transceive", super::ops::err(e)))?;
    let mut stub = Vec::new();
    loop {
        let pkt = DceRpcCoResponsePkt::try_from(raw.as_slice()).map_err(|e| FsError::new("io", format!("SMB: {e}")))?;
        let last = pkt.pfc_flags().last_frag();
        match pkt.into_content() {
            DcRpcCoPktResponseContent::Response(r) => stub.extend_from_slice(&r.stub_data),
            other => return Err(FsError::new("io", format!("SMB: RPC 応答が不正です: {other:?}"))),
        }
        if last {
            break;
        }
        raw = pipe.read(max_xmit).await.map_err(|e| super::ops::stage("ndr32_read", super::ops::err(e)))?;
    }
    decode_netr_share_enum_out(&stub)
}
