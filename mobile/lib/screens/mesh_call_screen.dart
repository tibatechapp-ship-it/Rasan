import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import '../config.dart';
import '../core/calls/webrtc_call_service.dart';
import '../core/mesh/local_mesh_service.dart';

class MeshCallScreen extends StatefulWidget {
  const MeshCallScreen({super.key, required this.userName});
  final String userName;

  @override
  State<MeshCallScreen> createState() => _MeshCallScreenState();
}

class _MeshCallScreenState extends State<MeshCallScreen> {
  final _mesh = LocalMeshService.instance;
  final _call = WebrtcCallService();
  final _msgCtrl = TextEditingController();

  List<MeshPeer> _peers = [];
  final List<Map<String, dynamic>> _messages = [];
  bool _inCall = false;
  bool _vpnProxyOn = Config.vpnProxyEnabled;

  StreamSubscription? _peersSub;
  StreamSubscription? _msgSub;
  StreamSubscription? _rtcSub;

  @override
  void initState() {
    super.initState();
    _init();
  }

  Future<void> _init() async {
    await _call.initRenderers();
    await _mesh.start(userName: widget.userName);

    _peersSub = _mesh.onPeersChanged.listen((list) {
      if (mounted) setState(() => _peers = list);
    });
    _msgSub = _mesh.onMessage.listen((msg) {
      if (mounted) setState(() => _messages.add(msg));
    });
    _rtcSub = _mesh.onRtcSignal.listen((packet) async {
      final fromId = packet['fromId'] as String;
      final signal = packet['signal'] as Map<String, dynamic>;
      if (signal['kind'] == 'offer' && mounted) {
        setState(() => _inCall = true);
      }
      await _call.handleSignal(
        fromPeerId: fromId,
        signal: signal,
        offlineMeshMode: true,
      );
    });
  }

  @override
  void dispose() {
    _peersSub?.cancel();
    _msgSub?.cancel();
    _rtcSub?.cancel();
    _msgCtrl.dispose();
    _call.disposeRenderers();
    super.dispose();
  }

  Future<void> _startCall(MeshPeer peer, {required bool video}) async {
    setState(() => _inCall = true);
    await _call.startCall(
      targetPeerId: peer.id,
      video: video,
      offlineMeshMode: true,
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: Text('Wi-Fi Mesh (${_peers.length} متصل)'),
        actions: [
          Row(
            children: [
              const Text('VPN', style: TextStyle(fontSize: 12)),
              Switch(
                value: _vpnProxyOn,
                onChanged: (v) => setState(() {
                  _vpnProxyOn = v;
                  Config.vpnProxyEnabled = v;
                }),
              ),
            ],
          ),
        ],
      ),
      body: Column(
        children: [
          if (_inCall)
            SizedBox(
              height: 220,
              child: Stack(
                children: [
                  RTCVideoView(_call.remoteRenderer),
                  Positioned(
                    right: 12,
                    top: 12,
                    width: 90,
                    height: 120,
                    child: RTCVideoView(_call.localRenderer, mirror: true),
                  ),
                  Positioned(
                    bottom: 8,
                    left: 0,
                    right: 0,
                    child: Center(
                      child: ElevatedButton.icon(
                        style: ElevatedButton.styleFrom(backgroundColor: Colors.red),
                        onPressed: () async {
                          await _call.hangUp();
                          if (mounted) setState(() => _inCall = false);
                        },
                        icon: const Icon(Icons.call_end),
                        label: const Text('إنهاء'),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          if (_peers.isNotEmpty)
            SizedBox(
              height: 56,
              child: ListView.builder(
                scrollDirection: Axis.horizontal,
                itemCount: _peers.length,
                itemBuilder: (_, i) {
                  final p = _peers[i];
                  return Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 6),
                    child: Chip(
                      label: Text(p.name),
                      deleteIcon: const Icon(Icons.videocam, size: 18),
                      onDeleted: () => _startCall(p, video: true),
                    ),
                  );
                },
              ),
            ),
          Expanded(
            child: ListView.builder(
              itemCount: _messages.length,
              itemBuilder: (_, i) {
                final m = _messages[i];
                final isMe = m['fromId'] == _mesh.nodeId;
                return Align(
                  alignment: isMe ? Alignment.centerRight : Alignment.centerLeft,
                  child: Container(
                    margin: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: isMe ? Colors.teal.shade700 : Colors.grey.shade800,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Text(
                      '${m['sender']}: ${m['text']}',
                      style: const TextStyle(color: Colors.white),
                    ),
                  ),
                );
              },
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(8),
            child: Row(
              children: [
                Expanded(
                  child: TextField(
                    controller: _msgCtrl,
                    decoration: const InputDecoration(hintText: 'رسالة مشفرة عبر Wi-Fi Mesh...'),
                  ),
                ),
                IconButton(
                  icon: const Icon(Icons.send),
                  onPressed: () async {
                    final text = _msgCtrl.text.trim();
                    if (text.isEmpty) return;
                    _msgCtrl.clear();
                    await _mesh.sendChatMessage(text);
                  },
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
