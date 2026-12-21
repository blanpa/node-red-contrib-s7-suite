/**
 * S7comm exchanges captured between real clients and real PLCs, as hex of the S7comm PDU (from
 * the 0x32): what the client asked and what the PLC answered. They keep our server answering and
 * our client reading as the real thing does.
 *
 * Sources: https://github.com/gymgit/s7-pcaps (WinCC with an S7-300 and an S7-400) and the
 * Wireshark sample captures https://wiki.wireshark.org/S7comm (libnodave's demo with an S7-300).
 */

export interface CapturedExchange {
  request: string;
  answer: string;
}

/**
 * WinCC reading nine items from an S7-300 (wincc_s300_setup-alarm-read_2): REAL DB1.DBD8, bit
 * DB1.DBX2.0, REAL DB1.DBD8 again, DWORD DB1.DBD4, WORD DB1.DBW0, bits M1.0 and M1.1, T0 and C0.
 * The PLC answers REAL with transport size REAL, bits with BIT, timers and counters with OCTET STRING.
 */
export const WINCC_S300_READ: CapturedExchange = {
  request: '320100000002006e00000409'
    + '120a10080001000184000040' + '120a10010001000184000010' + '120a10080001000184000040'
    + '120a10060001000184000020' + '120a10040001000184000000' + '120a10010001000083000008'
    + '120a10010001000083000009' + '120a101d000100001d000000' + '120a101c000100001c000000',
  answer: '3203000000020002003c00000409'
    + 'ff070004aabbccdd' + 'ff03000101' + '00' + 'ff070004aabbccdd' + 'ff040020feadbeef' + 'ff040010babe'
    + 'ff03000101' + '00' + 'ff03000101' + '00' + 'ff0900022125' + 'ff0900020013',
};

/** WinCC resetting bit M1.0 on that S7-300 (wincc_s300_setup-alarm-read-write) */
export const WINCC_S300_WRITE_BIT: CapturedExchange = {
  request: '320100000001000e00050501120a100100010000830000080003000100',
  answer: '3203000000010002000100000501ff',
};

/**
 * WinCC reading three pieces of data blocks in one DBREAD item (syntax ID 0xB0) from an S7-400
 * (wincc_s400_production): DB74.DBB108 2 bytes, DB76.DBB404 4 bytes, DB81.DBB60 2 bytes. Each
 * piece comes back as a return code byte and its bytes.
 */
export const WINCC_S400_DBREAD: CapturedExchange = {
  request: '320100000d000015000004011211b00302004a006c04004c0194020051003c',
  answer: '320300000d000002000f00000401ff09000bff040aff0544053eff040a',
};

/** libnodave's demo writing MD4 of an S7-300 (s7comm_varservice_libnodavedemo) */
export const LIBNODAVE_S300_WRITE: CapturedExchange = {
  request: '320100000003000e00080501120a100200040000830000200004002000000103',
  answer: '3203000000030002000100000501ff',
};

/** The items of a ReadVar or WriteVar request PDU */
export function capturedItems(request: string): Buffer[] {
  const pdu = Buffer.from(request, 'hex');
  const params = pdu.subarray(10, 10 + pdu.readUInt16BE(6));
  const items: Buffer[] = [];
  for (let at = 2, i = 0; i < params[1]; i++) {
    items.push(params.subarray(at, at + 2 + params[at + 1]));
    at += 2 + params[at + 1];
  }
  return items;
}
