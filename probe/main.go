// Command model-check delegates the request, protocol selection, credential
// handling and response checks to Magpie's own provider package.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	_ "github.com/yetone/magpie/internal/agent" // Registers Magpie's installed Codex version lookup.
	"github.com/yetone/magpie/internal/catalog"
	"github.com/yetone/magpie/internal/netproxy"
	"github.com/yetone/magpie/internal/plugin"
	"github.com/yetone/magpie/internal/provider"
)

type relay struct {
	ID       string            `json:"id"`
	Name     string            `json:"name"`
	Off      bool              `json:"off"`
	Protocol provider.Protocol `json:"protocol"`
	Models   []string          `json:"models"`
	Blocked  string            `json:"blocked,omitempty"`
}

type outcome struct {
	State    string            `json:"state"`
	Protocol provider.Protocol `json:"protocol,omitempty"`
	Millis   int64             `json:"ms"`
	Detail   string            `json:"detail,omitempty"`
}

func blocked(p *provider.Provider) string {
	switch {
	case p.TestsAs(provider.ClientCodex) != "":
		return "喜鹊不支持以 Codex 身份测试"
	case !p.Ready():
		return "供应商尚未配置完成"
	}
	return ""
}

func list(saved []provider.Provider) []relay {
	rows := make([]relay, 0, len(saved))
	for _, p := range saved {
		ids := slices.Clone(p.Models)
		if cached, _, ok := catalog.LiveShared(p.ID); ok {
			for _, model := range cached {
				ids = append(ids, model.ID)
			}
		} else {
			ids = append(ids, p.PickedFrom...)
		}
		slices.Sort(ids)
		rows = append(rows, relay{
			ID: p.ID, Name: p.Name, Off: p.Off, Protocol: p.CodexCheckProtocol(),
			Models: slices.Compact(ids), Blocked: blocked(&p),
		})
	}
	return rows
}

// Only return fixed descriptions. An upstream error may echo credentials or
// private URLs, even inside an HTTP 200 stream.
func describe(r provider.Result) string {
	msg := strings.ToLower(r.Error)
	switch {
	case r.Error == provider.KeysBarred || r.Error == provider.AccountsBarred || strings.Contains(msg, "no key"):
		return "没有可用于该模型的密钥"
	case strings.Contains(msg, "disabled in magpie"):
		return "模型在喜鹊设置中已禁用"
	case r.Status >= 400:
		label := map[int]string{400: "参数或模型不支持", 401: "鉴权失败", 402: "余额不足", 403: "拒绝访问", 404: "模型或接口不存在", 429: "请求受限", 502: "网关错误", 503: "服务暂不可用", 504: "网关超时"}[r.Status]
		if label == "" {
			label = "请求失败"
		}
		return fmt.Sprintf("HTTP %d · %s", r.Status, label)
	case strings.Contains(msg, "rate_limit") || strings.Contains(msg, "rate limit"):
		return "请求受限"
	case strings.Contains(msg, "certificate") || strings.Contains(msg, "tls"):
		return "TLS 连接失败"
	case strings.Contains(msg, "no such host"):
		return "域名解析失败"
	case strings.Contains(msg, "connect"):
		return "连接失败"
	case r.Status == 200:
		return "响应流报错或未收到有效回复"
	}
	return "喜鹊测试失败"
}

func check(p *provider.Provider, model string, wait time.Duration) outcome {
	if reason := blocked(p); reason != "" {
		return outcome{State: "skipped", Detail: reason}
	}
	if p.DecidesModel(model) || model == "" || len(model) > 256 || strings.ContainsAny(model, "\r\n\x00") {
		return outcome{State: "skipped", Detail: "请选择对话模型"}
	}
	netproxy.Install()
	provider.SetModelCheckWait(wait)
	ctx, cancel := context.WithTimeout(provider.TestAs(context.Background(), provider.ClientCodex), wait)
	defer cancel()
	started := time.Now()
	r := p.TestModels(ctx, []string{model})[0]
	result := outcome{Protocol: r.Protocol, Millis: time.Since(started).Milliseconds()}
	switch {
	case r.OK:
		result.State = "ok"
	case strings.HasPrefix(r.Error, "no answer in ") || ctx.Err() == context.DeadlineExceeded:
		result.State = "timeout"
		result.Detail = fmt.Sprintf("%d 秒内未收到回复", int(wait.Seconds()))
	default:
		result.State, result.Detail = "failed", describe(r)
	}
	return result
}

func main() {
	plugin.ServePages(false)
	plugin.ListInBackground(false)
	saved, err := provider.SavedRelays()
	if err != nil {
		os.Exit(1)
	}
	output := json.NewEncoder(os.Stdout)
	args := os.Args[1:]
	if len(args) == 1 && args[0] == "list" {
		output.Encode(list(saved))
		return
	}
	if len(args) != 4 || args[0] != "check" {
		os.Exit(2)
	}
	seconds, err := strconv.Atoi(args[3])
	if err != nil || seconds < 5 || seconds > 180 {
		os.Exit(2)
	}
	for _, p := range saved {
		if p.ID == args[1] {
			output.Encode(check(&p, args[2], time.Duration(seconds)*time.Second))
			return
		}
	}
	output.Encode(outcome{State: "skipped", Detail: "供应商已移除，请刷新列表"})
}
