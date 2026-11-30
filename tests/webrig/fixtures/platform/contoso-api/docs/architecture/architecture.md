# Contoso platform architecture

## Decisions

| Id | Decision | Status |
|---|---|---|
| D1 | The API alone calls Business Central | accepted |
| D2 | The contract lives in the web repo and is shared by path alias | accepted |
| D3 | Nightly jobs run in the API process | proposed |

## Risks

### R1 A token is replayed after the user leaves

Status: open

### R2 A customer environment is copied with its credentials

Status: open

### R3 Nightly jobs overlap on two instances

Status: accepted
