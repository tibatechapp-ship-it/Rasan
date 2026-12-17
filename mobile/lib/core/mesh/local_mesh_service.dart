import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:cryptography/cryptography.dart';

class MeshPeer {
  final String id;
  final String name;
  final String ip;
  final int wsPort;
  final List<int> publicKeyBytes;
  WebSocket? socket;
  SecretKey? sessionKey;

  MeshPeer({
    required this.id,
    required this.name,
    required this.ip,
    required this.wsPort,
    required this.publicKeyBytes,
  });
}

class LocalMeshService {
  LocalMeshService._();
  static final LocalMeshService instance = LocalMeshService._();

  static const int discoveryPort = 45454;

  final _x25519 = X25519();
  final _hkdf = Hkdf(hmac: Hmac.sha256(), outputLength: 32);
  final _aesGcm = AesGcm.with256bits();

  String nodeId = '';
  String displayName = Platform.localHostname;
  SimpleKeyPair? _identityKeyPair;
  List<int> _publicKeyBytes = [];

  HttpServer? _wsServer;
  RawDatagramSocket? _udpSocket;
  Timer? _beaconTimer;
  int _wsPort = 0;

  final Map<String, MeshPeer> _peers = {};
  final Set<String> _seenMessageIds = {};

  final _messageController = StreamController<Map<String, dynamic>>.broadcast();
  final _rtcSignalController = StreamController<Map<String, dynamic>>.broadcast();
  final _peersController = StreamController<List<MeshPeer>>.broadcast();

  Stream<Map<String, dynamic>> get onMessage => _messageController.stream;
  Stream<Map<String, dynamic>> get onRtcSignal => _rtcSignalController.stream;
  Stream<List<MeshPeer>> get onPeersChanged => _peersController.stream;

  bool _running = false;
  bool get isRunning => _running;

  Future<void> start({required String userName}) async {
    if (_running) return;
    _running = true;
    displayName = userName;
    nodeId = _randomId();

    _identityKeyPair = await _x25519.newKeyPair();
    final pub = await _identityKeyPair!.extractPublicKey();
    _publicKeyBytes = pub.bytes;

    _wsServer = await HttpServer.bind(InternetAddress.anyIPv4, 0);
    _wsPort = _wsServer!.port;
    _wsServer!.listen((HttpRequest req) async {
      if (WebSocketTransformer.isUpgradeRequest(req)) {
        final ws = await WebSocketTransformer.upgrade(req);
        _listenSocket(ws, remoteIp: req.connectionInfo?.remoteAddress.address ?? '');
      } else {
        req.response.statusCode = HttpStatus.forbidden;
        await req.response.close();
      }
    });

    _udpSocket = await RawDatagramSocket.bind(
      InternetAddress.anyIPv4,
      discoveryPort,
      reuseAddress: true,
    );
    _udpSocket!.broadcastEnabled = true;
    _udpSocket!.listen((RawSocketEvent event) {
      if (event == RawSocketEvent.read) {
        final dg = _udpSocket!.receive();
        if (dg == null) return;
        _handleBeacon(dg);
      }
    });

    _beaconTimer = Timer.periodic(const Duration(seconds: 3), (_) => _sendBeacon());
    _sendBeacon();
  }

  Future<void> stop() async {
    _running = false;
    _beaconTimer?.cancel();
    _udpSocket?.close();
    await _wsServer?.close(force: true);
    for (final p in _peers.values) {
      await p.socket?.close();
    }
    _peers.clear();
    _peersController.add([]);
  }

  void _sendBeacon() {
    if (_udpSocket == null) return;
    final payload = jsonEncode({
      'type': 'rasan_beacon',
      'id': nodeId,
      'name': displayName,
      'wsPort': _wsPort,
      'pub': base64Encode(_publicKeyBytes),
    });
    final bytes = utf8.encode(payload);
    try {
      _udpSocket!.send(bytes, InternetAddress('255.255.255.255'), discoveryPort);
    } catch (_) {}
  }

  Future<void> _handleBeacon(Datagram dg) async {
    try {
      final map = jsonDecode(utf8.decode(dg.data)) as Map<String, dynamic>;
      if (map['type'] != 'rasan_beacon') return;
      final peerId = map['id'] as String;
      if (peerId == nodeId) return;

      final ip = dg.address.address;
      final port = map['wsPort'] as int;
      final name = map['name'] as String;
      final pubBytes = base64Decode(map['pub'] as String);

      if (_peers.containsKey(peerId) && _peers[peerId]!.socket != null) return;

      final peer = MeshPeer(
        id: peerId,
        name: name,
        ip: ip,
        wsPort: port,
        publicKeyBytes: pubBytes,
      );
      peer.sessionKey = await _deriveSessionKey(pubBytes);
      _peers[peerId] = peer;
      _peersController.add(_peers.values.toList());

      if (nodeId.compareTo(peerId) < 0) {
        final ws = await WebSocket.connect('ws://$ip:$port');
        peer.socket = ws;
        ws.add(jsonEncode({
          'type': 'hello',
          'id': nodeId,
          'name': displayName,
          'pub': base64Encode(_publicKeyBytes),
        }));
        _listenSocket(ws, remoteIp: ip, knownPeerId: peerId);
      }
    } catch (_) {}
  }

  void _listenSocket(WebSocket ws, {required String remoteIp, String? knownPeerId}) {
    String? peerId = knownPeerId;
    ws.listen(
      (raw) async {
        try {
          final data = jsonDecode(raw as String) as Map<String, dynamic>;
          if (data['type'] == 'hello') {
            peerId = data['id'] as String;
            final pubBytes = base64Decode(data['pub'] as String);
            final peer = _peers[peerId!] ??
                MeshPeer(
                  id: peerId!,
                  name: data['name'] as String,
                  ip: remoteIp,
                  wsPort: 0,
                  publicKeyBytes: pubBytes,
                );
            peer.socket = ws;
            peer.sessionKey ??= await _deriveSessionKey(pubBytes);
            _peers[peerId!] = peer;
            _peersController.add(_peers.values.toList());
            return;
          }

          if (data['type'] == 'sealed' && peerId != null) {
            final peer = _peers[peerId];
            if (peer?.sessionKey == null) return;
            final plaintext = await _decrypt(data, peer!.sessionKey!);
            final inner = jsonDecode(plaintext) as Map<String, dynamic>;
            await _handleInnerPacket(inner, fromPeerId: peerId!);
          }
        } catch (_) {}
      },
      onDone: () {
        if (peerId != null) {
          _peers.remove(peerId);
          _peersController.add(_peers.values.toList());
        }
      },
    );
  }

  Future<void> _handleInnerPacket(Map<String, dynamic> inner, {required String fromPeerId}) async {
    final msgId = inner['msgId'] as String?;
    if (msgId == null || _seenMessageIds.contains(msgId)) return;
    _seenMessageIds.add(msgId);

    final kind = inner['kind'] as String? ?? 'chat';
    if (kind == 'rtc') {
      if (inner['to'] == nodeId || inner['to'] == 'all') {
        _rtcSignalController.add(inner);
      }
    } else {
      _messageController.add(inner);
    }

    final ttl = (inner['ttl'] as int?) ?? 1;
    if (ttl > 1) {
      final forwarded = Map<String, dynamic>.from(inner)..['ttl'] = ttl - 1;
      await _broadcastEncrypted(forwarded, excludePeerId: fromPeerId);
    }
  }

  Future<void> sendChatMessage(String text, {int ttl = 5}) async {
    final msgId = _randomId();
    _seenMessageIds.add(msgId);
    final packet = {
      'msgId': msgId,
      'kind': 'chat',
      'fromId': nodeId,
      'sender': displayName,
      'text': text,
      'ttl': ttl,
      'ts': DateTime.now().millisecondsSinceEpoch,
    };
    _messageController.add(packet);
    await _broadcastEncrypted(packet);
  }

  Future<void> sendRtcSignal(String toPeerId, Map<String, dynamic> signal) async {
    final msgId = _randomId();
    _seenMessageIds.add(msgId);
    final packet = {
      'msgId': msgId,
      'kind': 'rtc',
      'fromId': nodeId,
      'to': toPeerId,
      'signal': signal,
      'ttl': 3,
    };
    await _broadcastEncrypted(packet);
  }

  Future<void> _broadcastEncrypted(Map<String, dynamic> packet, {String? excludePeerId}) async {
    final jsonStr = jsonEncode(packet);
    for (final entry in _peers.entries) {
      if (entry.key == excludePeerId) continue;
      final peer = entry.value;
      if (peer.socket != null && peer.sessionKey != null) {
        final sealed = await _encrypt(jsonStr, peer.sessionKey!);
        peer.socket!.add(jsonEncode(sealed));
      }
    }
  }

  Future<SecretKey> _deriveSessionKey(List<int> remotePubBytes) async {
    final remotePub = SimplePublicKey(remotePubBytes, type: KeyPairType.x25519);
    final shared = await _x25519.sharedSecretKey(
      keyPair: _identityKeyPair!,
      remotePublicKey: remotePub,
    );
    return _hkdf.deriveKey(
      secretKey: shared, nonce: const <int>[],
      info: utf8.encode('rasan/mesh/v1'),
    );
  }

  Future<Map<String, dynamic>> _encrypt(String plain, SecretKey key) async {
    final box = await _aesGcm.encryptString(plain, secretKey: key);
    return {
      'type': 'sealed',
      'n': base64Encode(box.nonce),
      'c': base64Encode(box.cipherText),
      'm': base64Encode(box.mac.bytes),
    };
  }

  Future<String> _decrypt(Map<String, dynamic> sealed, SecretKey key) async {
    final box = SecretBox(
      base64Decode(sealed['c'] as String),
      nonce: base64Decode(sealed['n'] as String),
      mac: Mac(base64Decode(sealed['m'] as String)),
    );
    return _aesGcm.decryptString(box, secretKey: key);
  }

  String _randomId() {
    final r = Random.secure();
    return List.generate(12, (_) => r.nextInt(16).toRadixString(16)).join();
  }
}
